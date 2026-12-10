import { execFileSync, spawn } from "node:child_process"
import { createReadStream, existsSync } from "node:fs"
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { cpus, release, tmpdir } from "node:os"
import { extname, join, relative, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL(".", import.meta.url))
const output = resolve(process.env.RESULTS ?? join(root, "results.json"))
const rounds = Number(process.env.ROUNDS ?? 6)
const duration = Number(process.env.MS ?? 4000)
const scenes = (process.env.SCENES ?? "scroll,stress").split(",")
const browserPaths = {
  chrome: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  firefox: process.env.FIREFOX ?? "/Applications/Firefox.app/Contents/MacOS/firefox",
}
const browsers = (process.env.BROWSERS ?? "chrome,firefox").split(",")
const modes = ["base", "default", "off"]
const defaultRenderer = process.env.DEFAULT_RENDERER ?? "worker"
const orders = [[0, 1, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0], [1, 0, 2], [0, 2, 1]]
const buildDir = resolve(process.env.BUILD_DIR ?? join(root, "build"))
const builds = {
  base: resolve(buildDir, "base/dist"),
  head: resolve(buildDir, "head/dist"),
}
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }
if (!Number.isInteger(rounds) || rounds < 1 || !Number.isFinite(duration) || duration < 1000 || scenes.some((scene) => !["scroll", "stress", "idle"].includes(scene))) {
  throw new Error("Use at least one round, MS >= 1000, and SCENES from scroll,stress,idle")
}

if (!["worker", "main"].includes(defaultRenderer)) throw new Error("DEFAULT_RENDERER must be worker or main")
if (browsers.some((browser) => !Object.hasOwn(browserPaths, browser))) throw new Error("BROWSERS must contain chrome or firefox")

function cpuSeconds(time) {
  const [seconds, minutes = 0, hours = 0] = time.split(":").reverse().map(Number)
  return seconds + minutes * 60 + hours * 3600
}

function processTimes(rootPid) {
  const processes = execFileSync("ps", ["-axo", "pid=,ppid=,time="], { encoding: "utf8" }).trim().split("\n").map((line) => {
    const [pid, parent, time] = line.trim().split(/\s+/)
    return { pid: Number(pid), parent: Number(parent), time: cpuSeconds(time) }
  })
  const times = new Map()
  const visit = (pid) => {
    const process = processes.find((entry) => entry.pid === pid)
    if (!process) return
    times.set(pid, process.time)
    for (const child of processes.filter((entry) => entry.parent === pid)) visit(child.pid)
  }
  visit(rootPid)
  return { times, at: performance.now() }
}

function cpuBetween(start, end) {
  const vanished = [...start.times.keys()].filter((pid) => !end.times.has(pid)).length
  const created = [...end.times.keys()].filter((pid) => !start.times.has(pid)).length
  const seconds = [...end.times].reduce((sum, [pid, time]) => sum + time - (start.times.get(pid) ?? 0), 0)
  return { seconds, vanished, created, wallMs: end.at - start.at }
}

function makePlan(browser) {
  const tests = [{ browser, round: 0, scene: "scroll", mode: "base", token: `${browser}-warmup` }]
  for (let round = 0; round < rounds; round++) {
    // All six permutations balance the order of the variants over six rounds.
    const order = orders[round % orders.length]
    const sceneOrder = round % 2 === 0 ? scenes : [...scenes].reverse()
    for (const scene of sceneOrder) {
      for (const index of order) {
        const mode = modes[index]
        tests.push({ browser, round: round + 1, scene, mode, token: `${browser}-${tests.length}` })
      }
    }
  }
  return tests
}

function trialUrl(trial) {
  if (!trial) return null
  const { scene, mode, token } = trial
  return `/${mode === "base" ? "base" : "head"}/?${new URLSearchParams({ scene, mode, token, ms: duration })}`
}

function quantile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * fraction) - 1]
}

const report = {
  metadata: {
    time: new Date().toISOString(),
    os: release(), cpu: cpus()[0]?.model, node: process.version,
    base: (await readFile(join(buildDir, "base/revision"), "utf8")).trim(),
    head: (await readFile(join(buildDir, "head/revision"), "utf8")).trim(),
    rounds, duration, scenes, defaultRenderer,
  },
  trials: [],
}
let session
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://localhost")
    const parts = url.pathname.split("/")
    if (request.method === "POST") {
      const current = session?.plan[session.next]
      if (!current || current.token !== url.searchParams.get("token")) {
        response.writeHead(409).end("Unexpected trial")
        return
      }
      if (url.pathname === "/start") {
        session.start = processTimes(session.child.pid)
        response.writeHead(204).end()
        return
      }
      if (url.pathname === "/result") {
        const end = processTimes(session.child.pid)
        let raw = ""
        for await (const chunk of request) raw += chunk
        const data = JSON.parse(raw)
        const cpu = session.start && cpuBetween(session.start, end)
        const trial = { ...current, ...data, cpu }
        if (!data.error) {
          const { elapsedMs, gaps, refreshMs, errors } = data
          trial.stats = {
            fps: gaps.length * 1000 / elapsedMs,
            p95Ms: quantile(gaps, 0.95),
            p99Ms: quantile(gaps, 0.99),
            worstMs: Math.max(...gaps),
            latePct: 100 * gaps.filter((gap) => gap > refreshMs * 1.5).length / gaps.length,
            cpuPct: cpu?.vanished || !cpu?.wallMs ? null : cpu.seconds * 100000 / cpu.wallMs,
          }
          const renderer = current.mode === "default" ? defaultRenderer : "main"
          if (data[renderer] !== data.expected) trial.error = `Expected all 3D glass on the ${renderer}`
          if (renderer === "worker" && current.scene !== "idle" && !data.workerSamples.some((sample) => sample > 0)) {
            trial.error = "The worker reported no draw cycles"
          }
          if (errors.length) trial.error = errors.join("; ")
        }
        report.trials.push(trial)
        await writeFile(output, JSON.stringify(report, null, 2))
        const s = trial.stats
        console.log(current.browser, current.round, current.scene, current.mode, trial.error ??
          `${s.fps.toFixed(1)} fps | p99 ${s.p99Ms.toFixed(1)} ms | CPU ${s.cpuPct?.toFixed(1) ?? "n/a"}% | ${data.travel}px | viewport ${data.viewport.join("×")}`)
        session.start = null
        const next = trialUrl(session.plan[++session.next])
        response.setHeader("Content-Type", "application/json")
        response.end(JSON.stringify({ next }))
        if (!next) session.finish()
        return
      }
    }

    const directory = builds[parts[1]]
    const file = directory && resolve(directory, parts.slice(2).join("/") || "index.html")
    if (!file || relative(directory, file).startsWith("..") || !existsSync(file) || !(await stat(file)).isFile()) {
      response.writeHead(404).end()
      return
    }
    response.setHeader("Content-Type", mime[extname(file)] ?? "application/octet-stream")
    response.setHeader("Cache-Control", extname(file) === ".html" ? "no-store" : "public, max-age=3600")
    createReadStream(file).pipe(response)
  } catch (error) {
    response.writeHead(500).end(String(error))
    console.error(error)
    session?.fail(error)
  }
})

await new Promise((resolve, reject) => {
  server.once("error", reject)
  server.listen(0, "127.0.0.1", resolve)
})
const origin = `http://127.0.0.1:${server.address().port}`
console.log(origin)

try {
  for (const browser of browsers) {
    const binary = browserPaths[browser]
    if (!binary || !existsSync(binary)) throw new Error(`Set ${browser.toUpperCase()} to the path of its browser executable`)
    const profile = await mkdtemp(join(tmpdir(), `glass-bench-${browser}-`))
    const log = await open(join(root, `${browser}.log`), "w")
    const plan = makePlan(browser)
    if (browser === "firefox") {
      const prefs = {
        "browser.shell.checkDefaultBrowser": false,
        "browser.aboutwelcome.enabled": false,
        "browser.startup.homepage_override.mstone": "ignore",
        "browser.startup.firstrunSkipsHomepage": true,
        "app.update.auto": false,
        "app.update.disabledForTesting": true,
        "datareporting.healthreport.uploadEnabled": false,
        "browser.newtabpage.activity-stream.feeds.telemetry": false,
      }
      await writeFile(join(profile, "user.js"), Object.entries(prefs).map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join("\n"))
    }
    const url = origin + trialUrl(plan[0])
    const args = browser === "chrome"
      ? [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
        "--disable-background-networking", "--window-size=1280,920", "--window-position=36,75", url]
      : ["--no-remote", "--profile", profile, "--width", "1280", "--height", "920", "--new-window", url]
    const child = spawn(binary, args, { stdio: ["ignore", log.fd, log.fd] })
    try {
      await new Promise((finish, fail) => {
        session = { child, plan, next: 0, finish, fail, start: null }
        const timeoutMs = Math.max(30000, duration + 10000)
        const advanceDeadline = setInterval(() => {
          if (performance.now() - lastProgress > timeoutMs) {
            session.fail(new Error(`Timed out waiting for ${browser}; see ${browser}.log`))
            return
          }
          if (saved !== session.next) {
            saved = session.next
            lastProgress = performance.now()
          }
        }, 500)
        let saved = 0
        let lastProgress = performance.now()
        session.finish = () => { clearInterval(advanceDeadline); finish() }
        session.fail = (error) => { clearInterval(advanceDeadline); fail(error) }
        child.once("error", session.fail)
        child.once("exit", (code) => session?.child === child && session.fail(new Error(`${browser} exited with code ${code}`)))
      })
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM")
        await Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(2000)])
      }
      await log.close()
      await rm(profile, { recursive: true, force: true, maxRetries: 3 })
    }
  }
} finally {
  server.close()
}

if (report.trials.some((trial) => trial.error)) process.exitCode = 1
