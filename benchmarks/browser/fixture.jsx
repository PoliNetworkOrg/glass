import React from "react"
import { createRoot } from "react-dom/client"
import * as library from "./packages/glass/src/index.ts"

const { Glass, GlassProvider, glassPresets, glassColors } = library
const workerDrawRate = Reflect.get(library, "getWorkerDrawRate") ?? (() => null)
const params = new URLSearchParams(location.search)
const token = params.get("token")
const mode = params.get("mode")
const scene = params.get("scene")
const duration = Number(params.get("ms"))
const expected = scene === "stress" ? 18 : 2
/** Scenes where something outside the page scrolls it: the runner's touch gestures, or a finger on a real device */
const external = scene === "flick" || scene === "manual"
const frame = () => new Promise(requestAnimationFrame)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** A phone-sized viewport: the bars and the orbs are laid out to fit it */
const narrow = innerWidth < 720

const errors = []
const record = (message) => {
  if (errors.length < 20) errors.push(message)
}
const warn = console.warn
console.warn = (...args) => {
  if (String(args[0]).startsWith("glass:")) record(args.join(" "))
  warn(...args)
}
const error = console.error
console.error = (...args) => {
  record(`console.error: ${args.map(String).join(" ")}`)
  error(...args)
}
window.addEventListener("error", ({ message }) => record(message))
window.addEventListener("unhandledrejection", ({ reason }) => record(String(reason)))

// What the Frame lab of the demo measures (src/showcase/frame-lab.tsx), here with no UI: how often the page learns
// where it is scrolled, the longest wait between two positions, the waits the predictor takes for a stop, and how often a
// finger is heard of. On iOS these are what the scroll keepalive and the worker renderer were made to improve.

/** A wait longer than this between two positions is the page standing still, not a slow report, in ms */
const END = 300
/** A wait longer than this is what the glass's predictor takes for a stop, in ms (`STILL` in predict.ts) */
const STILL = 50

class Changes {
  count = 0
  time = 0
  gap = 0
  stops = 0
  last = 0
  y = Number.NaN

  see(t, y) {
    if (y === this.y) return
    const first = Number.isNaN(this.y)
    this.y = y
    const wait = t - this.last
    this.last = t
    if (first || wait >= END) return
    this.count++
    this.time += wait
    if (wait > this.gap) this.gap = wait
    if (wait > STILL) this.stops++
  }

  read() {
    return { hz: this.time > 0 ? (this.count * 1000) / this.time : null, gapMs: this.gap, stops: this.stops }
  }
}

class Touches {
  count = 0
  time = 0
  last = Number.NEGATIVE_INFINITY

  see(t) {
    const wait = t - this.last
    this.last = t
    if (wait >= END) return
    this.count++
    this.time += wait
  }

  read() {
    return this.time > 0 ? (this.count * 1000) / this.time : null
  }
}

function Fixture() {
  const renderer = mode === "off" ? { worker: false } : {}
  const keepalive = mode === "nokeepalive" ? { scrollKeepalive: false } : {}
  const glass = { force3D: true, options: glassPresets.regular, color: glassColors.light }
  // an orb drifts 155px right of where it starts: one that leaves its container (overflow hidden) altogether is out of
  // view, and isn't drawn
  const span = narrow ? innerWidth - 170 : 670
  return (
    <GlassProvider blur={2} {...renderer} {...keepalive}>
      <main>
        {Array.from({ length: 7 }, (_, index) => (
          <article key={index}><h2>Section {index + 1}</h2><p>Striped cards behind a fixed header and toolbar.</p></article>
        ))}
      </main>
      <header className="fixed header"><Glass {...glass} className="bar">Glass header</Glass></header>
      <footer className="fixed footer"><Glass {...glass} className="bar">Glass toolbar</Glass></footer>
      {scene === "stress" && (
        <div className="orbs" glass-ignore="">
          {Array.from({ length: 16 }, (_, index) => {
            const size = 72 + (index * 19) % 46
            const top = index < 8 ? index * 6 + 60 : innerHeight - 325 + (index - 8) * 10
            // on a phone the orbs are spread over the viewport, so every one stays on screen and is drawn
            const left = narrow ? 5 + (index * 117) % span : `calc(50% + ${(index * 117) % 670 - 440}px)`
            return (
              <Glass {...glass} layer={1} key={index} className="orb" style={{
                position: "absolute", width: size, height: size, left,
                top, animationDuration: `${2.5 + (index % 5) * 0.6}s`,
                animationDelay: `${-index * 0.37}s`,
              }}>{null}</Glass>
            )
          })}
        </div>
      )}
      {scene === "manual" && <div id="prompt" glass-ignore="">Wait…</div>}
    </GlassProvider>
  )
}

const prompt = (text) => {
  const element = document.querySelector("#prompt")
  if (element) element.textContent = text
}

async function send(path, data) {
  const response = await fetch(`/${path}?token=${token}`, {
    method: "POST",
    body: JSON.stringify(data ?? {}),
  })
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
  return response
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * fraction) - 1]
}

const content = "._polinetwork_glass-content"
function canvases() {
  const main = [...document.querySelectorAll(`${content} > canvas`)].filter((canvas) => canvas.width !== 300)
  const worker = [...document.querySelectorAll(`${content} > ._polinetwork_glass-canvas-holder > canvas`)]
  return { main: main.length, worker: worker.length }
}

function drawTotals() {
  const totals = globalThis.__glassDrawTotals
  return totals ? { ...totals } : null
}

function graphics() {
  const canvas = document.createElement("canvas")
  const gl = canvas.getContext("webgl2")
  const ext = gl?.getExtension("WEBGL_debug_renderer_info")
  const renderer = gl && (ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER))
  gl?.getExtension("WEBGL_lose_context")?.loseContext()
  return renderer
}

async function run() {
  const initialGaps = []
  let previous = await frame()
  const calibrationStart = previous
  while (previous - calibrationStart < 550) {
    const now = await frame()
    initialGaps.push(now - previous)
    previous = now
  }
  const refreshMs = percentile(initialGaps, 0.5)
  if (document.visibilityState !== "visible") throw new Error("Benchmark page is hidden")
  const gpu = graphics()
  if (!gpu) throw new Error("This browser could not create a WebGL2 context")

  const mount = performance.now()
  createRoot(document.querySelector("#root")).render(<Fixture />)
  let startupMs
  while (performance.now() - mount < 5000) {
    await frame()
    const active = canvases()
    if (active.main + active.worker === expected && (active.worker === 0 || workerDrawRate() > 0)) {
      startupMs = performance.now() - mount
      break
    }
  }
  if (startupMs == null) throw new Error(`Expected ${expected} initialized 3D canvases. Got ${JSON.stringify(canvases())}. ${errors.join(" ")}`)
  const startMode = canvases()
  const keepalive = document.querySelector("._polinetwork_glass-scroll-keepalive") !== null
  const coarse = matchMedia("(pointer: coarse)").matches
  let target = 0
  let scrollCommands = 0
  const interval = scene === "idle" || external ? null : setInterval(() => {
    target = target === 0 ? 1050 : 0
    scrollCommands++
    window.scrollTo({ top: target, behavior: "smooth" })
  }, 650)
  if (scene === "flick") await send("drive", { viewport: [innerWidth, innerHeight] })
  if (scene === "manual") {
    prompt("Flick the page up and down until it says done")
    // waits for the first finger, so the countdown starts once someone is there
    await new Promise((resolve) => window.addEventListener("touchstart", resolve, { once: true }))
  }
  await sleep(1100)

  const gaps = []
  const workerSamples = []
  let nextWorkerSampleAt = 500
  const scrollReports = new Changes()
  const touches = new Touches()
  const onTouchMove = (event) => touches.see(event.timeStamp)
  window.addEventListener("touchmove", onTouchMove, { passive: true, capture: true })
  await send("start")
  let lastFrame = await frame()
  const start = lastFrame
  const drawAtStart = drawTotals()
  let lastScroll = scrollY
  let travel = 0
  let movingFrames = 0
  const commandsAtStart = scrollCommands
  // a hidden page gets no frames, so a check in the loop would never see it: the event marks it
  let hidden = false
  const onVisibilityChange = () => { if (document.visibilityState !== "visible") hidden = true }
  document.addEventListener("visibilitychange", onVisibilityChange)
  while (lastFrame - start < duration) {
    const now = await frame()
    gaps.push(now - lastFrame)
    lastFrame = now
    const position = scrollY
    scrollReports.see(now, position)
    if (position !== lastScroll) movingFrames++
    travel += Math.abs(position - lastScroll)
    lastScroll = position
    if (now - start >= nextWorkerSampleAt) {
      workerSamples.push(workerDrawRate())
      nextWorkerSampleAt += 500
    }
  }
  const drawAtEnd = drawTotals()
  if (interval !== null) clearInterval(interval)
  window.removeEventListener("touchmove", onTouchMove, { capture: true })
  document.removeEventListener("visibilitychange", onVisibilityChange)
  prompt("Done")

  const endMode = canvases()
  if (hidden || document.visibilityState !== "visible") throw new Error("The page was hidden during the sample")
  // set by the build (context.py) when the renderer's context is lost: the glass stops updating, even if it comes back
  if (globalThis.__glassContextLost) throw new Error("The renderer lost its WebGL context")
  // a flick coasts and stops between fingers, where a scripted scroll keeps moving
  const minimum = external ? duration / 4 : duration
  if (scene !== "idle" && travel < minimum) throw new Error(`Only scrolled ${travel}px in ${duration}ms`)
  if (endMode.main !== startMode.main || endMode.worker !== startMode.worker) {
    throw new Error(`Renderer changed during the run: ${JSON.stringify({ startMode, endMode })}`)
  }
  const elapsedMs = lastFrame - start
  const response = await send("result", {
    elapsedMs, gaps, startupMs, refreshMs, travel, movingFrames, scrollCommands: scrollCommands - commandsAtStart,
    workerSamples, drawAtStart, drawAtEnd, expected, ...endMode, gpu, errors,
    scroll: scrollReports.read(), touchHz: touches.read(), keepalive, coarse,
    viewport: [innerWidth, innerHeight, devicePixelRatio], screen: [screen.width, screen.height, screenX, screenY], focused: document.hasFocus(),
    touch: navigator.maxTouchPoints, userAgent: navigator.userAgent,
  })
  const { next } = await response.json()
  if (next) location.replace(next)
}

if (token) run().catch(async (error) => {
  const response = await send("result", { error: error.stack || String(error), errors })
  const { next } = await response.json()
  if (next) location.replace(next)
})
