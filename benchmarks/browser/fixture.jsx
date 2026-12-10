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
const frame = () => new Promise(requestAnimationFrame)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const errors = []
const warn = console.warn
console.warn = (...args) => {
  if (String(args[0]).startsWith("glass:")) errors.push(args.join(" "))
  warn(...args)
}
window.addEventListener("error", ({ message }) => errors.push(message))
window.addEventListener("unhandledrejection", ({ reason }) => errors.push(String(reason)))

function Fixture() {
  const renderer = mode === "off" ? { worker: false } : {}
  const glass = { force3D: true, options: glassPresets.regular, color: glassColors.light }
  return (
    <GlassProvider blur={2} {...renderer}>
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
            return (
              <Glass {...glass} layer={1} key={index} className="orb" style={{
                position: "absolute", width: size, height: size, left: `calc(50% + ${(index * 117) % 670 - 440}px)`,
                top, animationDuration: `${2.5 + (index % 5) * 0.6}s`,
                animationDelay: `${-index * 0.37}s`,
              }}>{null}</Glass>
            )
          })}
        </div>
      )}
    </GlassProvider>
  )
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
  let target = 0
  let scrollCommands = 0
  const interval = scene === "idle" ? null : setInterval(() => {
    target = target === 0 ? 1050 : 0
    scrollCommands++
    window.scrollTo({ top: target, behavior: "smooth" })
  }, 650)
  await sleep(1100)

  const gaps = []
  const workerSamples = []
  let nextWorkerSampleAt = 500
  await send("start")
  let lastFrame = await frame()
  const start = lastFrame
  const drawAtStart = drawTotals()
  let lastScroll = scrollY
  let travel = 0
  let movingFrames = 0
  const commandsAtStart = scrollCommands
  let hidden = 0
  while (lastFrame - start < duration) {
    const now = await frame()
    gaps.push(now - lastFrame)
    lastFrame = now
    const position = scrollY
    if (position !== lastScroll) movingFrames++
    travel += Math.abs(position - lastScroll)
    lastScroll = position
    if (document.visibilityState !== "visible") hidden++
    if (now - start >= nextWorkerSampleAt) {
      workerSamples.push(workerDrawRate())
      nextWorkerSampleAt += 500
    }
  }
  const drawAtEnd = drawTotals()
  if (interval !== null) clearInterval(interval)

  const endMode = canvases()
  if (hidden) throw new Error(`The page was hidden for ${hidden} sampled frames`)
  if (scene !== "idle" && travel < duration) throw new Error(`Only scrolled ${travel}px in ${duration}ms`)
  if (endMode.main !== startMode.main || endMode.worker !== startMode.worker) {
    throw new Error(`Renderer changed during the run: ${JSON.stringify({ startMode, endMode })}`)
  }
  const elapsedMs = lastFrame - start
  const response = await send("result", {
    elapsedMs, gaps, startupMs, refreshMs, travel, movingFrames, scrollCommands: scrollCommands - commandsAtStart,
    workerSamples, drawAtStart, drawAtEnd, expected, ...endMode, gpu, errors,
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
