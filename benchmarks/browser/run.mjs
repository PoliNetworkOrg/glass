import { execFileSync, spawn } from "node:child_process"
import { createReadStream, existsSync, readFileSync, rmSync } from "node:fs"
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { cpus, networkInterfaces, release, tmpdir } from "node:os"
import { extname, join, relative, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL(".", import.meta.url))
const output = resolve(process.env.RESULTS ?? join(root, "results.json"))
const rounds = Number(process.env.ROUNDS ?? 6)
const duration = Number(process.env.MS ?? 4000)
const browserPaths = {
  chrome: process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  firefox: process.env.FIREFOX ?? "/Applications/Firefox.app/Contents/MacOS/firefox",
}
browserPaths["chrome-mobile"] = browserPaths.chrome
// device is a phone (or any browser) on the same network, opened by hand: nothing is launched for it. iphone is the same
// for an iPhone paired with this Mac (by cable, or over the network once paired), whose Safari is opened with devicectl.
// ios-simulator is Safari in an iPhone of Xcode's Simulator, booted and pointed at the runner with simctl
const knownBrowsers = ["chrome", "chrome-mobile", "firefox", "device", "iphone", "ios-simulator"]
/** Browsers the runner doesn't launch, which open its address and go through the trials on their own */
const remoteBrowsers = ["device", "iphone", "ios-simulator"]
const installed = ["chrome", "chrome-mobile", "firefox"].filter((browser) => existsSync(browserPaths[browser]))
// the only WebKit of an iPhone on a Mac, so it runs by default wherever Xcode has an iPhone simulator
const hasSimulator = () => {
  try {
    return simulators().some((device) => device.name.startsWith("iPhone"))
  } catch {
    return false
  }
}
if (!process.env.BROWSERS && process.platform === "darwin" && hasSimulator()) installed.push("ios-simulator")
const browsers = (process.env.BROWSERS ?? installed.join(",")).split(",")
const knownScenes = ["scroll", "stress", "idle", "flick", "manual"]
/** Scenes only some browsers can run: flick needs the DevTools protocol to touch, manual a finger on a device */
const sceneBrowsers = { flick: ["chrome", "chrome-mobile"], manual: remoteBrowsers }
const scenes = (process.env.SCENES ?? "scroll,stress").split(",")
/**
 * What is compared: base is the base build; the others are the head build with the provider's defaults (default), with
 * `worker={false}` (off), or with `scrollKeepalive={false}` (nokeepalive)
 */
const knownModes = ["base", "default", "off", "nokeepalive"]
const modes = (process.env.MODES ?? "base,default,off").split(",")
const defaultRenderer = process.env.DEFAULT_RENDERER ?? "worker"
const baseRenderer = process.env.BASE_RENDERER ?? "any"
const expectedRenderer = { base: baseRenderer, default: defaultRenderer, off: "main", nokeepalive: defaultRenderer }
const cpuThrottle = Number(process.env.CPU_THROTTLE ?? 4)
/** The simulator to run in, by name or UDID: by default a booted iPhone, or else the newest available one */
const simulatorChoice = process.env.SIMULATOR
/** The paired iPhone to run on, by name or UDID: by default the only one, or the first that is connected */
const iphoneChoice = process.env.IPHONE
const [mobileWidth, mobileHeight, mobileScale] = (process.env.MOBILE_VIEWPORT ?? "390x844x3").split("x").map(Number)
/** The touch flicks of the flick scene: how far the finger moves and how fast, in CSS px and px/s */
const flickPx = Number(process.env.FLICK_PX ?? 600)
const flickSpeed = Number(process.env.FLICK_SPEED ?? 2400)
const buildDir = resolve(process.env.BUILD_DIR ?? join(root, "build"))
const builds = {
  base: resolve(buildDir, "base/dist"),
  head: resolve(buildDir, "head/dist"),
}
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }
// the phones reach the runner over the network; the simulator shares this machine's
const onDevice = browsers.includes("device") || browsers.includes("iphone")
// a device reaches the runner over the network, at a port that stays the same between runs
const host = process.env.HOST ?? (onDevice ? "0.0.0.0" : "127.0.0.1")
const port = Number(process.env.PORT ?? (onDevice ? 8642 : 0))

if (!Number.isInteger(rounds) || rounds < 1 || !Number.isFinite(duration) || duration < 1000 || scenes.some((scene) => !knownScenes.includes(scene))) {
  throw new Error(`Use at least one round, MS >= 1000, and SCENES from ${knownScenes.join(",")}`)
}
if (!["worker", "main"].includes(defaultRenderer)) throw new Error("DEFAULT_RENDERER must be worker or main")
if (!["worker", "main", "any"].includes(baseRenderer)) throw new Error("BASE_RENDERER must be worker, main or any")
if (browsers.length === 0 || browsers.some((browser) => !knownBrowsers.includes(browser))) {
  throw new Error(`BROWSERS must name some of ${knownBrowsers.join(",")}`)
}
if (modes.length < 2 || modes.some((mode) => !knownModes.includes(mode)) || new Set(modes).size !== modes.length) {
  throw new Error(`MODES must name at least two of ${knownModes.join(",")}`)
}
if (!Number.isFinite(cpuThrottle) || cpuThrottle < 1) throw new Error("CPU_THROTTLE must be 1 or more")
if (![mobileWidth, mobileHeight, mobileScale].every((n) => n > 0)) throw new Error("MOBILE_VIEWPORT is WIDTHxHEIGHTxSCALE")
for (const [scene, allowed] of Object.entries(sceneBrowsers)) {
  const others = browsers.filter((browser) => !allowed.includes(browser))
  if (scenes.includes(scene) && others.length) throw new Error(`The ${scene} scene only runs in ${allowed.join(", ")}, not ${others.join(", ")}`)
}

function cpuSeconds(time) {
  const [seconds, minutes = 0, hours = 0] = time.split(":").reverse().map(Number)
  return seconds + minutes * 60 + hours * 3600
}

/** The CPU time of `rootPid` and its descendants, or of those of them whose command matches `only` */
function processTimes(rootPid, only) {
  const processes = execFileSync("ps", ["-axo", "pid=,ppid=,time=,command="], { encoding: "utf8" }).trim().split("\n").map((line) => {
    const [pid, parent, time, ...command] = line.trim().split(/\s+/)
    return { pid: Number(pid), parent: Number(parent), time: cpuSeconds(time), command: command.join(" ") }
  })
  const times = new Map()
  const visit = (pid) => {
    const process = processes.find((entry) => entry.pid === pid)
    if (!process) return
    if (!only || only.test(process.command)) times.set(pid, process.time)
    for (const child of processes.filter((entry) => entry.parent === pid)) visit(child.pid)
  }
  visit(rootPid)
  return { times, at: performance.now() }
}

/** Safari's own processes in a simulator: the app and its web content, GPU and networking processes */
const SIMULATOR_SAFARI = /\/(MobileSafari|com\.apple\.WebKit\.[A-Za-z]+)(\s|$)/

function cpuBetween(start, end) {
  const vanished = [...start.times.keys()].filter((pid) => !end.times.has(pid)).length
  const created = [...end.times.keys()].filter((pid) => !start.times.has(pid)).length
  const seconds = [...end.times].reduce((sum, [pid, time]) => sum + time - (start.times.get(pid) ?? 0), 0)
  return { seconds, vanished, created, wallMs: end.at - start.at }
}

/** The order of the modes in round `round`: a Latin square and its mirror, so each mode runs first, last and between */
function order(round) {
  const n = modes.length
  const rotated = modes.map((_, index) => modes[(index + round) % n])
  return Math.floor(round / n) % 2 === 0 ? rotated : rotated.reverse()
}

function makePlan(browser) {
  const tests = [{ browser, round: 0, scene: scenes[0], mode: modes[0], token: `${browser}-warmup` }]
  for (let round = 0; round < rounds; round++) {
    const sceneOrder = round % 2 === 0 ? scenes : [...scenes].reverse()
    for (const scene of sceneOrder) {
      for (const mode of order(round)) {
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

function median(values) {
  const valid = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (valid.length === 0) return null
  const middle = Math.floor(valid.length / 2)
  return valid.length % 2 ? valid[middle] : (valid[middle - 1] + valid[middle]) / 2
}

/** The address a phone on the same network reaches this machine at */
function lanAddress() {
  const addresses = Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? []).filter((entry) => entry.family === "IPv4" && !entry.internal).map((entry) => ({ name, address: entry.address })))
  return (addresses.find((entry) => entry.name === "en0") ?? addresses[0])?.address ?? "localhost"
}

/** The simulators Xcode has, as `xcrun simctl list` describes them */
function simulators() {
  const { devices } = JSON.parse(execFileSync("xcrun", ["simctl", "list", "devices", "available", "-j"], { encoding: "utf8" }))
  return Object.entries(devices).flatMap(([runtime, list]) => list.map((device) => ({ ...device, runtime })))
    .filter((device) => /\.iOS-/.test(device.runtime))
}

/** Boots the chosen simulator if it isn't, and returns it with the pid of its launchd, which every app in it runs under */
async function bootSimulator() {
  let all
  try {
    all = simulators()
  } catch {
    throw new Error("No Xcode simulators here: install Xcode and an iOS runtime")
  }
  const iphones = all.filter((device) => device.name.startsWith("iPhone"))
  const device = simulatorChoice
    ? all.find((entry) => entry.udid === simulatorChoice || entry.name === simulatorChoice)
    : iphones.find((entry) => entry.state === "Booted") ?? iphones.at(-1)
  if (!device) throw new Error(simulatorChoice ? `No available simulator is called ${simulatorChoice}` : "No iPhone simulator is available")
  if (device.state !== "Booted") execFileSync("xcrun", ["simctl", "boot", device.udid])
  execFileSync("xcrun", ["simctl", "bootstatus", device.udid, "-b"], { stdio: "ignore", timeout: 300000 })
  // shows it, from inside Xcode where it lives; a simulator without its window still runs
  try {
    const developer = execFileSync("xcode-select", ["-p"], { encoding: "utf8" }).trim()
    execFileSync("open", [join(developer, "Applications/Simulator.app"), "--args", "-CurrentDeviceUDID", device.udid], { stdio: "ignore" })
  } catch {}
  const launchd = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).split("\n")
    .find((line) => line.includes("launchd_sim") && line.includes(device.udid))
  return { ...device, pid: launchd ? Number(launchd.trim().split(/\s+/)[0]) : null }
}

/** The paired iPhone to run on, as devicectl describes it */
function pairedIphone() {
  let devices
  try {
    const file = join(tmpdir(), `glass-bench-devices-${process.pid}.json`)
    execFileSync("xcrun", ["devicectl", "list", "devices", "--quiet", "--json-output", file], { stdio: "ignore" })
    devices = JSON.parse(readFileSync(file, "utf8")).result.devices
    rmSync(file, { force: true })
  } catch {
    throw new Error("devicectl couldn't list devices: install Xcode, and pair the iPhone with this Mac in Finder or Xcode")
  }
  const iphones = devices.filter((device) => device.hardwareProperties?.reality === "physical" && device.hardwareProperties?.deviceType === "iPhone")
    .map((device) => ({
      name: device.deviceProperties.name, udid: device.hardwareProperties.udid,
      os: device.deviceProperties.osVersionNumber, transport: device.connectionProperties?.transportType,
      paired: device.connectionProperties?.pairingState === "paired",
    }))
  const iphone = iphoneChoice
    ? iphones.find((entry) => entry.udid === iphoneChoice || entry.name === iphoneChoice)
    : iphones.find((entry) => entry.transport === "wired") ?? iphones[0]
  if (!iphone) throw new Error(iphoneChoice ? `No paired iPhone is called ${iphoneChoice}` : "No iPhone is paired with this Mac: connect it by cable and trust this computer")
  if (!iphone.paired) throw new Error(`${iphone.name} isn't paired with this Mac: unlock it and trust this computer`)
  return iphone
}

/** Opens `url` in Safari on `iphone`, bringing it to the front */
function openOnIphone(iphone, url) {
  execFileSync("xcrun", ["devicectl", "device", "process", "launch", "--quiet", "--device", iphone.udid,
    "--payload-url", url, "com.apple.mobilesafari"], { stdio: ["ignore", "ignore", "pipe"], timeout: 60000 })
}

/** A DevTools protocol connection to a browser, with commands sent to one of its pages once `attach` found it */
class DevTools {
  #socket
  #next = 1
  #pending = new Map()
  session = null

  static async connect(profile, child) {
    const file = join(profile, "DevToolsActivePort")
    const deadline = performance.now() + 20000
    let text = ""
    while (!text.includes("\n")) {
      if (exited(child)) throw new Error("Chrome exited before it opened DevTools")
      if (performance.now() > deadline) throw new Error("Chrome didn't open DevTools in 20s")
      if (existsSync(file)) text = await readFile(file, "utf8")
      if (!text.includes("\n")) await sleep(100)
    }
    const [port, path] = text.trim().split("\n")
    const devtools = new DevTools()
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true })
      socket.addEventListener("error", () => reject(new Error("Couldn't connect to Chrome's DevTools")), { once: true })
    })
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(data)
      const pending = message.id && devtools.#pending.get(message.id)
      if (!pending) return
      devtools.#pending.delete(message.id)
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`))
      else pending.resolve(message.result)
    })
    socket.addEventListener("close", () => {
      for (const pending of devtools.#pending.values()) pending.reject(new Error("DevTools closed"))
      devtools.#pending.clear()
    })
    devtools.#socket = socket
    return devtools
  }

  send(method, params = {}, sessionId = this.session) {
    const id = this.#next++
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method })
      this.#socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  async attach() {
    const deadline = performance.now() + 10000
    let page
    while (!page) {
      const { targetInfos } = await this.send("Target.getTargets", {}, null)
      page = targetInfos.find((target) => target.type === "page")
      if (!page && performance.now() > deadline) throw new Error("Chrome opened no page")
      if (!page) await sleep(100)
    }
    const { sessionId } = await this.send("Target.attachToTarget", { targetId: page.targetId, flatten: true }, null)
    this.session = sessionId
  }

  close() {
    this.#socket?.close()
  }
}

async function launch(browser, profile, log, url) {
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
    const args = ["--no-remote", "--profile", profile, "--width", "1280", "--height", "920", "--new-window", url]
    return { child: spawn(browserPaths.firefox, args, { stdio: ["ignore", log.fd, log.fd] }), devtools: null }
  }

  // Chrome opens a blank page and is pointed at the first trial over DevTools, once the emulation is set, which stays
  // for the trials that follow in the same tab
  const args = [`--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--window-size=1280,920", "--window-position=36,75",
    "--remote-debugging-port=0", "about:blank"]
  const child = spawn(browserPaths[browser], args, { stdio: ["ignore", log.fd, log.fd] })
  let devtools
  const start = async () => {
    devtools = await DevTools.connect(profile, child)
    await devtools.attach()
    if (browser === "chrome-mobile") {
      await devtools.send("Emulation.setDeviceMetricsOverride", {
        width: mobileWidth, height: mobileHeight, deviceScaleFactor: mobileScale, mobile: true,
      })
      await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
      await devtools.send("Emulation.setCPUThrottlingRate", { rate: cpuThrottle })
    }
    await devtools.send("Page.navigate", { url })
  }
  // a command Chrome never answers would wait forever, and the caller has no child to stop until this returns
  try {
    await within(start(), 30000, `${browser} didn't start in 30s`)
    return { child, devtools }
  } catch (error) {
    devtools?.close()
    await stop(child)
    throw error
  }
}

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null
}

/** Rejects with `message` if `promise` hasn't settled in `ms`; what it was waiting for is left to fail on its own */
async function within(promise, ms, message) {
  promise.catch(() => {})
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })])
  } finally {
    clearTimeout(timer)
  }
}

/** Stops a browser and waits for it to exit: one left running would share the machine with the next browser */
async function stop(child) {
  if (exited(child)) return
  const exit = new Promise((resolve) => child.once("exit", resolve))
  child.kill("SIGTERM")
  if (!await Promise.race([exit.then(() => true), sleep(2000).then(() => false)])) {
    child.kill("SIGKILL")
    await exit
  }
}

/** Touch flicks up and down the page, a finger moving `flickPx` at `flickSpeed` and let go, until `session.driving` ends */
async function drive(session, viewport) {
  const [width, height] = viewport
  let down = true
  while (session.driving) {
    await session.devtools.send("Input.synthesizeScrollGesture", {
      x: Math.round(width / 2), y: Math.round(height * 0.55),
      yDistance: down ? -flickPx : flickPx, speed: flickSpeed,
      gestureSourceType: "touch", preventFling: false, repeatCount: 1,
    })
    down = !down
    // the page coasts for a while before the next finger catches it
    await sleep(120)
  }
}

const report = {
  metadata: {
    time: new Date().toISOString(),
    os: release(), cpu: cpus()[0]?.model, node: process.version,
    base: (await readFile(join(buildDir, "base/revision"), "utf8")).trim(),
    head: (await readFile(join(buildDir, "head/revision"), "utf8")).trim(),
    rounds, duration, scenes, modes, browsers, defaultRenderer, baseRenderer,
    mobile: browsers.includes("chrome-mobile") ? { viewport: [mobileWidth, mobileHeight, mobileScale], cpuThrottle } : null,
    flick: scenes.includes("flick") ? { px: flickPx, speed: flickSpeed } : null,
  },
  trials: [],
}
// now, so a run that fails before its first trial doesn't leave the last run's results to be summarized
await writeFile(output, JSON.stringify(report, null, 2))
let session

/** Checks what a trial reports against what its mode and browser should have given, and returns why not, if not */
function problems(current, data) {
  const renderer = expectedRenderer[current.mode]
  if (data.errors.length) return data.errors.join("; ")
  if (renderer !== "any" && data[renderer] !== data.expected) return `Expected all 3D glass on the ${renderer}`
  if (renderer === "worker" && current.scene !== "idle" && !data.workerSamples.some((sample) => sample > 0)) {
    return "The worker reported no draw cycles"
  }
  if (current.mode === "nokeepalive" && data.keepalive) return "The scroll keepalive ran though it was turned off"
  if (current.browser === "chrome-mobile" && (!data.coarse || !data.touch)) return "The phone emulation didn't give a touch screen"
  if ((current.scene === "flick" || current.scene === "manual") && data.touchHz == null) return "No touch moves were seen"
  return null
}

async function onResult(current, request, response) {
  // before the last flick is waited for, which runs past the end of the sample
  const end = session.child ? processTimes(session.child.pid, session.only) : null
  if (session.drive) {
    session.driving = false
    await session.drive
    session.drive = null
  }
  let raw = ""
  for await (const chunk of request) raw += chunk
  const data = JSON.parse(raw)
  const cpu = session.start && end && cpuBetween(session.start, end)
  const trial = { ...current, ...data, cpu }
  if (!data.error) {
    const { elapsedMs, gaps, refreshMs } = data
    trial.stats = {
      fps: gaps.length * 1000 / elapsedMs,
      p95Ms: quantile(gaps, 0.95),
      p99Ms: quantile(gaps, 0.99),
      worstMs: gaps.reduce((worst, gap) => Math.max(worst, gap), -Infinity),
      latePct: 100 * gaps.filter((gap) => gap > refreshMs * 1.5).length / gaps.length,
      cpuPct: !cpu || cpu.vanished || !cpu.wallMs ? null : cpu.seconds * 100000 / cpu.wallMs,
      workerHz: median(data.workerSamples ?? []),
      scrollHz: data.scroll?.hz ?? null,
      scrollGapMs: data.scroll?.gapMs ?? null,
      stops: data.scroll?.stops ?? null,
      touchHz: data.touchHz ?? null,
    }
    trial.error = problems(current, data) ?? undefined
  }
  report.trials.push(trial)
  await writeFile(output, JSON.stringify(report, null, 2))
  const s = trial.stats
  const n = (value, digits = 1) => value?.toFixed(digits) ?? "n/a"
  console.log(current.browser, current.round, current.scene, current.mode, trial.error ??
    `${n(s.fps)} fps | p99 ${n(s.p99Ms)} ms | CPU ${n(s.cpuPct)}% | scroll ${n(s.scrollHz, 0)}/s, longest ${n(s.scrollGapMs, 0)} ms` +
    `${s.touchHz ? ` | touch ${n(s.touchHz, 0)}/s` : ""}${s.workerHz != null ? ` | glass ${n(s.workerHz, 0)}/s` : ""} | ${data.travel}px | viewport ${data.viewport.join("×")}`)
  session.start = null
  const following = session.plan[++session.next]
  if (following?.scene === "manual" && following.round !== current.round) console.log(`Round ${following.round}: flick the page when it asks`)
  const next = trialUrl(following)
  response.setHeader("Content-Type", "application/json")
  response.end(JSON.stringify({ next }))
  if (!next) session.finish()
}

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
      if (url.pathname === "/drive") {
        if (!session.devtools) throw new Error("Only a browser driven over DevTools can be flicked")
        let raw = ""
        for await (const chunk of request) raw += chunk
        const { viewport } = JSON.parse(raw)
        session.driving = true
        session.drive = drive(session, viewport).catch((error) => session.fail(error))
        response.writeHead(204).end()
        return
      }
      if (url.pathname === "/start") {
        session.start = session.child ? processTimes(session.child.pid, session.only) : null
        response.writeHead(204).end()
        return
      }
      if (url.pathname === "/result") {
        await onResult(current, request, response)
        return
      }
    }

    // the address a device is pointed at: it goes on to the trial the run is at, so a reload picks up where it was
    if (url.pathname === "/" && session?.device) {
      session.contacted = true
      response.writeHead(302, { Location: trialUrl(session.plan[session.next]), "Cache-Control": "no-store" }).end()
      return
    }

    const directory = builds[parts[1]]
    const file = directory && resolve(directory, parts.slice(2).join("/") || "index.html")
    if (!file || relative(directory, file).startsWith("..") || !existsSync(file) || !(await stat(file)).isFile()) {
      response.writeHead(404).end()
      return
    }
    if (session?.device) session.contacted = true
    response.setHeader("Content-Type", mime[extname(file)] ?? "application/octet-stream")
    response.setHeader("Cache-Control", extname(file) === ".html" ? "no-store" : "public, max-age=3600")
    createReadStream(file).pipe(response)
  } catch (error) {
    if (!response.headersSent) response.writeHead(500).end(String(error))
    console.error(error)
    session?.fail(error)
  }
})

await new Promise((resolve, reject) => {
  server.once("error", reject)
  server.listen(port, host, resolve)
})
const origin = `http://127.0.0.1:${server.address().port}`
console.log(origin)

try {
  for (const browser of browsers) {
    const plan = makePlan(browser)
    if (browser === "ios-simulator") {
      const simulator = await bootSimulator()
      console.log(`\n${simulator.name} (${simulator.runtime.split(".").at(-1)}, ${simulator.udid})`)
      await new Promise((finish, fail) => {
        // its CPU is that of Safari's processes, which run on this machine under the simulator's launchd
        const child = simulator.pid ? { pid: simulator.pid } : null
        session = { device: true, child, only: SIMULATOR_SAFARI, plan, next: 0, start: null, contacted: false }
        watchProgress(session, browser, finish, fail, Math.max(60000, duration * 3 + 30000))
        try {
          execFileSync("xcrun", ["simctl", "openurl", simulator.udid, `${origin}/`])
        } catch (error) {
          session.fail(error)
        }
      })
      continue
    }
    if (browser === "iphone") {
      const iphone = pairedIphone()
      const address = `http://${lanAddress()}:${server.address().port}/`
      console.log(`\n${iphone.name} (iOS ${iphone.os}, ${iphone.transport === "wired" ? "cable" : "network"}, ${iphone.udid})`)
      console.log(`Opening ${address} in its Safari: it loads the pages over Wi-Fi, so it has to be on this Mac's network.`)
      console.log("Keep it unlocked, with the screen on, until the run says it is done.")
      if (scenes.includes("manual")) console.log("When the page asks, flick it up and down until it says done.")
      console.log("")
      await new Promise((finish, fail) => {
        // its own, not `session`, which the next browser takes over: the timer would open Safari again for that one
        const phone = { device: true, plan, next: 0, start: null, contacted: false }
        session = phone
        let retry
        watchProgress(phone, browser, () => { clearInterval(retry); finish() }, (error) => { clearInterval(retry); fail(error) },
          Math.max(180000, duration * 3 + 30000))
        // opened again while it hasn't come: a locked phone doesn't open the page, and a phone off the Wi-Fi can't
        const openPage = () => {
          if (phone.contacted) return clearInterval(retry)
          try {
            openOnIphone(iphone, address)
          } catch (error) {
            phone.fail(new Error(`devicectl couldn't open Safari on ${iphone.name}: ${String(error.stderr ?? error).trim()}`))
          }
        }
        retry = setInterval(() => {
          if (!phone.contacted) console.log(`${iphone.name} hasn't opened ${address} yet: is it unlocked, and on the same Wi-Fi?`)
          openPage()
        }, 20000)
        openPage()
      })
      console.log("\nDone: the phone can be put away")
      continue
    }
    if (browser === "device") {
      console.log(`\nOn the phone, on the same Wi-Fi, open  http://${lanAddress()}:${server.address().port}/`)
      console.log("Keep the screen on and Safari in front until the run says it is done.")
      if (scenes.includes("manual")) console.log("When the page asks, flick it up and down until it says done.")
      console.log("")
      await new Promise((finish, fail) => {
        session = { device: true, plan, next: 0, start: null, contacted: false }
        watchProgress(session, browser, finish, fail, Math.max(180000, duration * 3 + 30000))
      })
      console.log("\nDone: the phone can be put away")
      continue
    }

    const binary = browserPaths[browser]
    if (!binary || !existsSync(binary)) throw new Error(`Set ${browser.replace("-mobile", "").toUpperCase()} to the path of its browser executable`)
    const profile = await mkdtemp(join(tmpdir(), `glass-bench-${browser}-`))
    const log = await open(join(root, `${browser}.log`), "w")
    let launched
    try {
      launched = await launch(browser, profile, log, origin + trialUrl(plan[0]))
      const { child, devtools } = launched
      await new Promise((finish, fail) => {
        session = { child, devtools, plan, next: 0, start: null, driving: false, drive: null }
        watchProgress(session, browser, finish, fail, Math.max(30000, duration + 10000))
        child.once("error", session.fail)
        child.once("exit", (code) => session?.child === child && session.fail(new Error(`${browser} exited with code ${code}`)))
      })
    } finally {
      if (session) session.driving = false
      launched?.devtools?.close()
      if (launched) await stop(launched.child)
      await log.close()
      await rm(profile, { recursive: true, force: true, maxRetries: 3 })
    }
  }
} finally {
  server.close()
}

/** Fails the session when no trial finishes within `timeoutMs`; a device has all the time it needs to be opened */
function watchProgress(current, browser, finish, fail, timeoutMs) {
  let saved = 0
  let lastProgress = performance.now()
  const advanceDeadline = setInterval(() => {
    if (current.device && !current.contacted) lastProgress = performance.now()
    if (performance.now() - lastProgress > timeoutMs) {
      current.fail(new Error(`Timed out waiting for ${browser}${current.device ? "" : `; see ${browser}.log`}`))
      return
    }
    if (saved !== current.next) {
      saved = current.next
      lastProgress = performance.now()
    }
  }, 500)
  current.finish = () => { clearInterval(advanceDeadline); finish() }
  current.fail = (error) => { clearInterval(advanceDeadline); fail(error) }
}

if (report.trials.some((trial) => trial.error)) process.exitCode = 1
