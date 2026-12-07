import { readFile, writeFile } from "node:fs/promises"

const [input = "results.json", output = "summary.json"] = process.argv.slice(2)
const { metadata, trials } = JSON.parse(await readFile(input, "utf8"))
const modes = ["base", "default", "off"]
const metrics = [
  ["fps", (trial) => trial.stats.fps],
  ["p95Ms", (trial) => trial.stats.p95Ms],
  ["p99Ms", (trial) => trial.stats.p99Ms],
  ["latePct", (trial) => trial.stats.latePct],
  ["cpuPct", (trial) => trial.stats.cpuPct],
  ["startupMs", (trial) => trial.startupMs],
  ["travel", (trial) => trial.travel],
  ["workerHz", (trial) => median(trial.workerSamples)],
  ["drawHz", (trial) => drawRate(trial, "batches")],
  ["fixedHz", (trial) => drawRate(trial, "fixed") / 2 || null],
  ["canvasPerSec", (trial) => drawRate(trial, "canvases")],
]

function drawRate({ drawAtStart: start, drawAtEnd: end }, key) {
  if (!start || !end || end.time <= start.time) return null
  return (end[key] - start[key]) * 1000 / (end.time - start.time)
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
    excluded.push({ key, errors: batch.filter((trial) => trial.error).map((trial) => trial.error), case: "Incomplete batch" })
    continue
  }
  const rates = new Set(batch.map((trial) => refreshBucket(trial.refreshMs)))
  const viewports = new Set(batch.map((trial) => trial.viewport.join("×")))
  if (rates.size !== 1 || viewports.size !== 1) {
    excluded.push({ key, rates: [...rates], viewports: [...viewports], case: "Inconsistent refresh or viewport" })
    continue
  }
  const [hz] = rates
  const { browser, scene } = batch[0]
  compatible.push({ browser, scene, hz, modes: Object.fromEntries(batch.map((trial) => [trial.mode, trial])) })
}

const groups = []
for (const [, batches] of Map.groupBy(compatible, ({ browser, scene, hz }) => `${browser}/${scene}/${hz}`)) {
  const { browser, scene, hz } = batches[0]
  const medians = {}
  const paired = {}
  for (const [metric, value] of metrics) {
    medians[metric] = Object.fromEntries(modes.map((mode) => [mode, median(batches.map((batch) => value(batch.modes[mode])))]))
    const comparisons = [["default", "base"], ["off", "base"], ["default", "off"]]
    paired[metric] = {}
    for (const [candidate, control] of comparisons) {
      const differences = []
      const relative = []
      for (const batch of batches) {
        const a = value(batch.modes[candidate])
        const b = value(batch.modes[control])
        if (Number.isFinite(a) && Number.isFinite(b)) {
          differences.push(a - b)
          if (b) relative.push((a - b) / b * 100)
        }
      }
      paired[metric][`${candidate}-vs-${control}`] = {
        delta: median(differences),
        relativePct: median(relative),
        range: differences.length ? [Math.min(...differences), Math.max(...differences)] : null,
      }
    }
  }
  groups.push({ browser, scene, hz, rounds: batches.length, medians, paired })
}
await writeFile(output, JSON.stringify({ metadata, groups, excluded }, null, 2))
console.table(groups.map(({ browser, scene, hz, rounds, medians }) => ({
  browser, scene, hz, rounds,
  ...Object.fromEntries(["fps", "p99Ms", "latePct", "cpuPct", "drawHz", "fixedHz"].map((key) => [
    key, modes.map((mode) => medians[key][mode]?.toFixed(1) ?? "—").join(" / "),
  ])),
})))
if (excluded.length) console.log("Excluded batches:", excluded)
