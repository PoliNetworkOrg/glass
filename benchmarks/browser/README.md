# Glass browser benchmark

Compare the same React fixture against two Git revisions using production Vite builds. Each round tests the base, the head with default settings, and the head with `worker={false}`.

## Reproduce PR #9

Run on macOS with Git, Node 24, pnpm, and hardware-accelerated Chrome and Firefox. The browsers open visible windows with temporary profiles. Keep each browser on the same display throughout its run. Start at the repository root.

```sh
git fetch origin main refs/pull/9/head
pnpm install --frozen-lockfile
cd benchmarks/browser
sh build.sh ../.. 84e286af8b621c9649b1f164e18929d84ae7fcb4 bf883ede25d17f3aa32c9bf6bcacfc5fce93c6dd
node run.mjs
node summarize.mjs
```

The build extracts the selected Git revisions and shares the installed workspace dependencies across both builds. The two lockfiles in this comparison resolve the same runtime versions, including React 19.3.1, Motion 12.43.0, Zod 4.6.7 and Vite 7.3.8. For other revision pairs, use a checkout with dependency versions compatible with both. Set `BUILD_DIR` on both build and runner commands to keep multiple comparisons.

Set `CHROME` and `FIREFOX` to the browser executables if they live outside the standard macOS locations. Use `BROWSERS=chrome` or `BROWSERS=firefox` to run a single browser. The defaults are six rounds, four seconds per sample, and two workloads. Override these with `ROUNDS`, `MS`, or `SCENES`. The available scenes are `scroll`, `stress`, and `idle`. The head's default is expected to draw in a worker. For a head intended to default to the main thread on the measured browser, run with `DEFAULT_RENDERER=main`.

The runner serves the fixtures on loopback and writes raw trials to `results.json` as they complete. The summary writes `summary.json` and prints medians in base, head default, head worker-off order. It drops the initial warmup navigation and groups complete rounds with matching page cadence and viewport.

## Measurements

- **Scroll** repeats native smooth-scroll calls between 0 and 1050 CSS px behind two fixed 3D glass bars.
- **Stress** repeats the scroll with sixteen moving glass elements on a higher layer. Both scenes use a local CSS background.
- **Page timing** comes from `requestAnimationFrame` intervals. Late intervals exceed 1.5 times the page's measured refresh period. Each trial verifies the number and renderer of the 3D glass canvases.
- **CPU** comes from the cumulative CPU time of the browser and its child processes. One fully used core is 100%. GPU execution and time in the OS compositor are outside this metric.

## Count canvas updates

Use a separate build directory and Python 3 to instrument both revisions where they copy newly rendered pixels to a glass canvas. Use these runs for redraw cadence and the uninstrumented runs for CPU and page frame pacing.

```sh
BUILD_DIR="$PWD/build-draw" INSTRUMENT_DRAW=1 sh build.sh ../.. 84e286a bf883ede
BUILD_DIR="$PWD/build-draw" RESULTS=draw-results.json ROUNDS=3 SCENES=stress node run.mjs
node summarize.mjs draw-results.json draw-summary.json
```

`drawHz` is the frequency of batches that copy updated pixels to glass canvases. `fixedHz` is the average update frequency of the two fixed bars. `canvasPerSec` counts all copies across the scene. The counters measure work submitted to canvases before compositor presentation. The instrumentation uses source anchors from the tested renderer. If those anchors change, the build reports which one needs updating.

## Scope of the recorded run

The tests used an M1 Pro MacBook Pro, Chrome for Testing 156.0.8078.47 with a 60 Hz page cadence, and Firefox 161.0.1 with a 120 Hz page cadence. Both reported hardware WebGL renderers. The comparison covers desktop programmatic scrolling and animation. Touch input, the Safari keepalive, physical presentation latency, and the PR's live-canvas background workload need separate measurements.
