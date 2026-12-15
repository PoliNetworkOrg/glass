import { readFile, writeFile } from "node:fs/promises"

const [input = "results.json", output = "summary.json"] = process.argv.slice(2)
const { metadata, trials } = JSON.parse(await readFile(input, "utf8"))
const modes = metadata.modes ?? ["base", "default", "off"]
/** Each metric, how it is read from a trial, and which way is better: 1 higher, -1 lower, 0 neither */
const metrics = [
  ["fps", (trial) => trial.stats.fps, 1],
  ["p95Ms", (trial) => trial.stats.p95Ms, -1],
  ["p99Ms", (trial) => trial.stats.p99Ms, -1],
  ["latePct", (trial) => trial.stats.latePct, -1],
  ["cpuPct", (trial) => trial.stats.cpuPct, -1],
  ["startupMs", (trial) => trial.startupMs, -1],
  ["travel", (trial) => trial.travel, 0],
  ["workerHz", (trial) => trial.stats.workerHz ?? median(trial.workerSamples ?? []), 1],
  ["scrollHz", (trial) => trial.stats.scrollHz, 1],
  ["scrollGapMs", (trial) => trial.stats.scrollGapMs, -1],
  ["stops", (trial) => trial.stats.stops, -1],
  ["touchHz", (trial) => trial.stats.touchHz, 1],
  ["drawHz", (trial) => drawRate(trial, "batches"), 1],
  ["fixedHz", (trial) => {
    const rate = drawRate(trial, "fixed")
    return rate == null ? null : rate / 2
  }, 1],
  ["canvasPerSec", (trial) => drawRate(trial, "canvases"), 0],
]
/** The metrics a verdict is given for, those that say whether the glass got smoother or cheaper */
const judged = ["fps", "p99Ms", "latePct", "cpuPct", "scrollHz", "scrollGapMs", "workerHz", "drawHz", "fixedHz"]
/**
 * A verdict needs this many rounds, every one of them changed the same way by more than the metric's noise floor. All
 * of n rounds agree by chance one time in 2^(n-1): 3 rounds made a quarter of the verdicts of a run of the same code
 * against itself, 5 rounds make one in 16
 */
const MIN_ROUNDS = Number(process.env.MIN_ROUNDS ?? 5)
/**
 * The change below which a round says nothing, as an absolute amount and a fraction of the control. From comparing the
 * same code against itself in Chrome: fps and scroll rates move by hundredths at a locked 60Hz, and CPU by up to 10%
 */
const floors = {
  fps: { abs: 0.5 },
  p99Ms: { abs: 1 },
  latePct: { abs: 0.5 },
  cpuPct: { abs: 1, rel: 0.05 },
  scrollHz: { abs: 1 },
  scrollGapMs: { abs: 4 },
  workerHz: { abs: 2 },
  drawHz: { abs: 2 },
  fixedHz: { abs: 2 },
}

/**
 * Draws a second over the whole sample, null without the totals. Not over the time between the first and last draw:
 * glass that doesn't change isn't drawn, so a page that scrolled for a second of four drew at a quarter of its rate
 */
function drawRate({ drawAtStart: start, drawAtEnd: end, elapsedMs }, key) {
  if (!start || !end || !elapsedMs) return null
  const rate = (end[key] - start[key]) * 1000 / elapsedMs
  return Number.isFinite(rate) ? rate : null
}

function median(values) {
  const valid = values.filter(Number.isFinite).sort((a, b) => a - b)
  const middle = Math.floor(valid.length / 2)
  if (valid.length === 0) return null
  return valid.length % 2 ? valid[middle] : (valid[middle - 1] + valid[middle]) / 2
}

function refreshBucket(ms) {
  return Math.round(1000 / ms / 5) * 5
}

const batches = Map.groupBy(trials.filter((trial) => trial.round > 0),
  (trial) => `${trial.browser}/${trial.scene}/${trial.round}`)
const excluded = []
const compatible = []
for (const [key, batch] of batches) {
  if (batch.length !== modes.length || batch.some((trial) => trial.error)) {
    excluded.push({ key, errors: batch.filter((trial) => trial.error).map((trial) => `${trial.mode}: ${trial.error}`), case: "Incomplete batch" })
    continue
  }
  const rates = new Set(batch.map((trial) => refreshBucket(trial.refreshMs)))
  const viewports = new Set(batch.map((trial) => trial.viewport.join("×")))
  if (rates.size !== 1 || viewports.size !== 1) {
    excluded.push({ key, rates: [...rates], viewports: [...viewports], case: "Inconsistent refresh or viewport" })
    continue
  }
  const [hz] = rates
  const [viewport] = viewports
  const { browser, scene } = batch[0]
  compatible.push({ browser, scene, hz, viewport, modes: Object.fromEntries(batch.map((trial) => [trial.mode, trial])) })
}

// every mode against the base, and the head's default against its other settings
const comparisons = [
  ...modes.filter((mode) => mode !== "base").map((mode) => [mode, "base"]),
  ...modes.filter((mode) => mode !== "base" && mode !== "default").map((mode) => ["default", mode]),
].filter(([candidate, control]) => modes.includes(candidate) && modes.includes(control))

/** better or worse when every round moved that way past the floor, same when they didn't, null without enough rounds */
function verdict(metric, pairs, direction) {
  if (direction === 0 || pairs.length < MIN_ROUNDS) return null
  const { abs = 0, rel = 0 } = floors[metric] ?? {}
  const moved = (a, b) => Math.abs(a - b) > abs && Math.abs(a - b) > rel * Math.abs(b)
  if (pairs.every(([a, b]) => moved(a, b) && (a - b) * direction > 0)) return "better"
  if (pairs.every(([a, b]) => moved(a, b) && (a - b) * direction < 0)) return "worse"
  return "same"
}

const groups = []
// rounds at another window size draw another workload, so they are kept apart
for (const [, batches] of Map.groupBy(compatible, ({ browser, scene, hz, viewport }) => `${browser}/${scene}/${hz}/${viewport}`)) {
  const { browser, scene, hz, viewport } = batches[0]
  const medians = {}
  const paired = {}
  for (const [metric, value, direction] of metrics) {
    medians[metric] = Object.fromEntries(modes.map((mode) => [mode, median(batches.map((batch) => value(batch.modes[mode])))]))
    paired[metric] = {}
    for (const [candidate, control] of comparisons) {
      const differences = []
      const relative = []
      const pairs = []
      for (const batch of batches) {
        const a = value(batch.modes[candidate])
        const b = value(batch.modes[control])
        if (Number.isFinite(a) && Number.isFinite(b)) {
          pairs.push([a, b])
          differences.push(a - b)
          if (b) relative.push((a - b) / b * 100)
        }
      }
      paired[metric][`${candidate}-vs-${control}`] = {
        delta: median(differences),
        relativePct: median(relative),
        range: differences.length ? [Math.min(...differences), Math.max(...differences)] : null,
        rounds: pairs.length,
        verdict: verdict(metric, pairs, direction),
      }
    }
  }
  groups.push({ browser, scene, hz, viewport, rounds: batches.length, medians, paired })
}

const regressions = groups.flatMap(({ browser, scene, hz, paired }) => judged
  .filter((metric) => paired[metric]["default-vs-base"]?.verdict === "worse")
  .map((metric) => `${browser}/${scene}/${hz}Hz ${metric}`))
await writeFile(output, JSON.stringify({ metadata, groups, excluded, regressions }, null, 2))

console.log(`base ${metadata.base}\nhead ${metadata.head}\n`)
console.log(`Medians, in mode order ${modes.join(" / ")}`)
console.table(groups.map(({ browser, scene, hz, viewport, rounds, medians }) => ({
  browser, scene, hz, viewport, rounds,
  ...Object.fromEntries(["fps", "p99Ms", "latePct", "cpuPct", "scrollHz", "scrollGapMs", "touchHz", "workerHz"]
    .filter((key) => modes.some((mode) => medians[key][mode] != null))
    .map((key) => [key, modes.map((mode) => medians[key][mode]?.toFixed(1) ?? "—").join(" / ")])),
})))

const mark = { better: "▲", worse: "▼", same: "≈" }
for (const [candidate, control] of comparisons) {
  const name = `${candidate}-vs-${control}`
  console.log(`\n${candidate} against ${control}: median change; ▲ better or ▼ worse past the noise in every round, ≈ not`)
  console.table(groups.map(({ browser, scene, hz, rounds, paired }) => ({
    browser, scene, hz, rounds,
    ...Object.fromEntries(judged.filter((metric) => paired[metric][name].delta != null).map((metric) => {
      const { relativePct, delta, verdict } = paired[metric][name]
      const change = relativePct != null ? `${relativePct >= 0 ? "+" : ""}${relativePct.toFixed(1)}%` : delta.toFixed(1)
      return [metric, `${change} ${verdict ? mark[verdict] : ""}`.trim()]
    })),
  })))
}
if (groups.some(({ rounds }) => rounds < MIN_ROUNDS)) console.log(`\nA verdict takes at least ${MIN_ROUNDS} complete rounds (MIN_ROUNDS).`)
console.log("A blank mark: too few rounds measured it (CPU is missing in a round where a browser process exited).")
if (excluded.length) console.log("\nExcluded batches:", excluded)
if (regressions.length) {
  console.log("\nThe head is worse than the base in every round in:", regressions.join(", "))
  if (process.env.FAIL_ON_REGRESSION === "1") process.exitCode = 1
}
if (excluded.some(({ errors }) => errors?.length)) process.exitCode = 1
