# Glass browser benchmark

Compares two Git revisions of the glass in real browsers: desktop Chrome and Firefox, a phone emulated in Chrome,
Safari in Xcode's iOS Simulator, and a real iPhone, by cable or over Wi-Fi. It reports frame pacing, CPU, how often the page hears of the scroll, how often the glass is drawn, and every
error. Each round runs the base and the head's settings back to back in a balanced order. A metric gets a verdict only
when it moved the same way, past its noise, in every round.

## Quick start

Start at the repository root, with Node 24 or newer, pnpm, Python 3 and Chrome.

```sh
pnpm install --frozen-lockfile
pnpm bench
```

`pnpm bench` runs `sh benchmarks/browser/bench.sh [base] [head]`. It builds `origin/main` and the working tree as it is
on disk, uncommitted changes included. Then it runs both in every browser found and prints the summary. To compare
other revisions, pass them: `pnpm bench main my-branch`. Pass `WORKTREE` to mean the files on disk. The exit code is 1
when a trial failed. With `FAIL_ON_REGRESSION=1` it is also 1 when the head's default was worse than the base in every
round on a judged metric.

The browsers open visible windows with temporary profiles. Keep each one on the same display, and leave the machine
alone while they run.

## What is compared

`MODES` picks the variants of each round. The default is `base,default,off`.

| Mode | Build | Provider |
| --- | --- | --- |
| `base` | base | its defaults |
| `default` | head | its defaults |
| `off` | head | `worker={false}`, the glass drawn on the page's thread |
| `nokeepalive` | head | `scrollKeepalive={false}`, without the scroll-driven animation that has iOS report the scroll more often |

The summary compares every mode with `base`, and `default` with each other head mode.

## Scenes

Set `SCENES` to a comma-separated list. The default is `scroll,stress`.

- **scroll**: native smooth-scroll calls between 0 and 1050 CSS px, behind two fixed 3D glass bars.
- **stress**: the same scroll with sixteen moving glass orbs on a higher layer.
- **idle**: the two bars and no scroll.
- **flick**: touch flicks up and down the page, a finger moving 600 CSS px at 2400 px/s and let go, so the page coasts
  before the next one (`FLICK_PX`, `FLICK_SPEED`). Chrome makes them as real touch input through DevTools. This is the
  path a phone takes: the glass draws ahead of the scroll by a frame after a `touchstart`, and the touch moves are
  counted. Chrome only.
- **manual**: the page asks for a finger and waits for one, then measures while you flick it. `device`, `iphone` and
  `ios-simulator` only.

## Browsers

`BROWSERS` takes a comma-separated list. It defaults to every installed one of `chrome`, `chrome-mobile` and `firefox`,
plus `ios-simulator` where Xcode has an iPhone simulator. `iphone` and `device` only run when named.
Set `CHROME` and `FIREFOX` to the executables if they live outside `/Applications`.

### A phone in Chrome: `chrome-mobile`

Desktop Chrome with a phone's viewport (`MOBILE_VIEWPORT`, default `390x844x3`, an iPhone's CSS size and pixel ratio),
a touch screen and a CPU slowed down `CPU_THROTTLE` times (default 4). Each trial checks that the page saw a coarse
pointer and touch points. So the touch-only code runs: the scroll keepalive, and the scroll lead after a `touchstart`.
The bars and orbs are laid out to fit the narrow viewport.

It is still Chrome, so it says nothing about WebKit. It doesn't reproduce Safari's page frames held to 60 a second, or
the worker's 120 a second timer, which only Safari gets. It also doesn't reproduce iOS's late scroll reports, or the
GPU and memory of a phone. Use it to catch regressions in the mobile paths quickly. Use a device for numbers that
describe an iPhone.

### Safari in the iOS Simulator: `ios-simulator`

This is the iPhone's WebKit, on the Mac's GPU, with nothing to set up beyond Xcode and an iOS runtime. The runner boots
the simulator (`SIMULATOR`, a name or UDID; by default a booted iPhone, else the newest) and opens its address in
Safari with `simctl openurl`. The simulator shares this machine's network, so nothing listens beyond loopback.

Unlike Chrome, it runs the code paths Safari on iOS takes. The page's frames are held to 60 a second and the worker
draws the glass on its 120 a second timer (`workerHz` near 120). The page also hears of the scroll late, with gaps of
150ms and more, like a real iPhone. Its CPU is that of Safari's own processes in the simulator: `MobileSafari` and the
`com.apple.WebKit` web content, GPU and networking processes. Those run on the Mac's CPU and GPU, so CPU and frame
times rank variants but don't predict a phone's.

There is no automated touch in the simulator. Xcode's `simctl` has no touch input, and `safaridriver` touch and mouse
actions on iOS hang its session (Safari 27.3). Scripted scroll covers the scroll, stress and idle scenes. `manual`
works with the pointer dragging in the Simulator window.

### A real iPhone by cable: `iphone`

```sh
BROWSERS=iphone SCENES=scroll,stress pnpm bench
```

The runner finds the iPhone paired with this Mac with `devicectl` (`IPHONE`, a name or UDID; by default the one on a
cable, else the first). Then it opens the runner's address in Safari on it, so nothing has to be typed on the phone.
The phone needs:

- to be paired: connect it by cable once, unlock it and trust this computer; Developer Mode on (Settings › Privacy &
  Security), which Xcode asks for when it first sees the phone;
- to be on the Mac's Wi-Fi. The pages travel over the network, while the cable only tells Safari to open them.

If the phone hasn't opened the address after 20 seconds, for example because it was locked, the runner opens it again
and says so. Everything below for `device` applies too, the 60fps flag above all.

### A real phone over Wi-Fi: `device`

```sh
BROWSERS=device SCENES=scroll,stress pnpm bench
```

The runner listens on the network at port 8642 (`PORT`) and prints an address such as `http://192.168.1.20:8642/`.
Open it on the phone, on the same Wi-Fi. The phone goes through the trials by itself and the summary is printed at the
end. A reload picks up at the trial the run was at. Plain HTTP is enough here: nothing in the fixture needs a secure
context. macOS may ask whether Node can accept incoming connections; allow it.

Before an iPhone run:

- **Safari's 60fps flag decides what you measure.** Settings › Apps › Safari › Advanced › Feature Flags › "Prefer Page
  Rendering Updates near 60fps" is on by default, which is what users have. With it on, the page's frames come 60
  times a second on a 120Hz display. With it off they come about 120 times. Leave it on to measure what users get. The
  summary groups trials by the page's frame rate, so a run with it off shows up as 120Hz.
- **Low Power Mode off.** It holds the display to 60Hz.
- **Auto-Lock off, or longer than the run**, and Safari in front. A trial on a hidden page fails.
- **The same orientation and zoom throughout.** A batch whose viewport changed is left out of the summary.

There is no CPU figure from a phone. The frame and scroll numbers, the worker's draw rate and the draw counters (see
below) are what tell the variants apart there. `SCENES=manual` measures real flicks. A finger isn't repeatable, so it
takes more rounds to give a verdict.

## Measurements

- **fps, p95Ms, p99Ms, latePct**: page frames, from `requestAnimationFrame` intervals. A frame is late when its
  interval exceeds 1.5 times the refresh period measured before the glass mounts.
- **cpuPct**: the CPU time of the browser and its child processes over the trial; one fully used core is 100%. GPU work
  and the OS compositor are outside it. Not available on a device.
- **scrollHz, scrollGapMs, stops**: what the demo's Frame lab measures (`src/showcase/frame-lab.tsx`): how often the
  page learns of a new scroll position while it moves, the longest wait between two, and how many waits were over 50ms.
  A wait that long is what the glass's predictor takes for a stop. Waits of 300ms or more count as standing still and
  are left out.
- **touchHz**: how often touch moves arrive while a finger moves. Flick and manual scenes.
- **workerHz**: how many times a second the worker drew the glass (`getWorkerDrawRate`), sampled every 500ms.
- **startupMs**: from mounting the fixture until every 3D glass has a canvas, and the worker, if any, has drawn.

### Errors

A trial fails, and its round is left out of the summary, when any of these happen:

- a page error, an unhandled rejection, a `console.error` or a `glass:` warning;
- a lost WebGL context;
- fewer 3D canvases than glass elements, or a renderer change during the trial;
- glass drawn on the wrong thread for the mode (`DEFAULT_RENDERER`, default `worker`; `BASE_RENDERER`, default `any`);
- a worker that never drew;
- the scroll keepalive running in `nokeepalive`;
- no touch screen in `chrome-mobile`, or no touch moves in a touch scene;
- too little scrolling, or a page hidden during the trial.

## Reading the summary

The first table gives medians per browser, scene and page frame rate, in mode order. Then there is one table per
comparison, with each metric's median paired change:

- `▲` when the candidate was better in every round, each time by more than the metric's noise floor;
- `▼` when it was worse in every round, each time by more than the floor;
- `≈` when it wasn't;
- no mark when fewer rounds than `MIN_ROUNDS` (default 5) measured it.

The floors (in `summarize.mjs`) come from a run of the same code against itself in Chrome. At a locked 60Hz, fps and
the scroll rate moved by hundredths and CPU by up to 10% between variants. With three rounds, a quarter of the metrics
still got a verdict by chance, which is why five is the minimum. Six rounds, the default, agree by chance one time in
32. Small changes need more rounds (`ROUNDS`) or longer trials (`MS`, default 4000). CPU is missing in a round where a
browser process exited during the trial, so it may have fewer rounds than the rest.

The runner writes raw trials to `results.json` as they complete, and the summary writes `summary.json`. It drops the
warmup navigation and keeps only complete rounds whose modes ran at the same page frame rate and viewport.

## Step by step

`bench.sh` runs these three steps. Run them yourself to reuse a build across runs or browsers.

```sh
cd benchmarks/browser
sh build.sh ../.. origin/main WORKTREE
node run.mjs
node summarize.mjs
```

The build extracts each revision into a temporary directory, or for `WORKTREE` copies the files git tracks or doesn't
ignore. It shares the installed workspace dependencies across both builds, so use a checkout whose dependency versions
suit both revisions. Set `BUILD_DIR` on both the build and run commands to keep several comparisons. `RESULTS` and
`SUMMARY` set where results go.

### Count canvas updates

Instruments both revisions where they copy newly drawn pixels to a glass canvas. Use a separate build directory, and
keep these runs for redraw cadence; the uninstrumented runs are for CPU and frame pacing.

```sh
BUILD_DIR="$PWD/build-draw" INSTRUMENT_DRAW=1 sh build.sh ../.. origin/main WORKTREE
BUILD_DIR="$PWD/build-draw" RESULTS=draw-results.json ROUNDS=3 SCENES=stress node run.mjs
node summarize.mjs draw-results.json draw-summary.json
```

`drawHz` is the frequency of batches that copy updated pixels to glass canvases. `fixedHz` is the average update
frequency of the two fixed bars. `canvasPerSec` counts all copies across the scene. The counters measure work
submitted to canvases, before compositor presentation. They work on a device too. The instrumentation finds its place
in the renderer by source anchors; if those change, the build says which one to update.

## Recorded runs

PR #9 was measured with this harness on an M1 Pro MacBook Pro, in Chrome for Testing 156.0.8078.47 at a 60Hz page
cadence and Firefox 161.0.1 at 120Hz, both with hardware WebGL:

```sh
git fetch origin main refs/pull/9/head
BASE_RENDERER=main DEFAULT_RENDERER=worker BROWSERS=chrome,firefox \
  sh benchmarks/browser/bench.sh 84e286af8b621c9649b1f164e18929d84ae7fcb4 bf883ede25d17f3aa32c9bf6bcacfc5fce93c6dd
```

That comparison covered desktop programmatic scrolling and animation. On an iPhone, the Frame lab measured these
during flicks, with the 60fps flag on (the default) and one run each:

| | Scroll per frame | Touch moves |
| --- | --- | --- |
| Keepalive off | 33/s | 60/s |
| Keepalive on | 40/s | 95/s |

The page's frames dropped to about 40 a second during those flicks. The worker's 120 a second timer kept its pace,
which is why the worker renderer is the default. `MODES=default,nokeepalive` and `BROWSERS=device` measure the same
things with this harness.
