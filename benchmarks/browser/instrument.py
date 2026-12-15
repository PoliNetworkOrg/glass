"""Add optional draw counters to the disposable source archives."""
from pathlib import Path
import sys


def insert(path, target, replacement):
    text = path.read_text()
    if text.count(target) != 1:
        raise ValueError(f"{path}: expected exactly one matching statement")
    path.write_text(text.replace(target, replacement))


root = Path(sys.argv[1]) / "packages/glass/src/3D"
renderer = root / "renderer.ts"
hook = '''
type DrawBenchmark = { batches: number; canvases: number; fixed: number; time: number; lastReport: number }
const drawBenchmark = { batches: 0, canvases: 0, fixed: 0, time: 0, lastReport: 0 }
const benchmarkGlobal = globalThis as typeof globalThis & { __glassDrawTotals?: DrawBenchmark }

'''
class_statement = "\nexport class GlassRenderer {" if "export class GlassRenderer {" in renderer.read_text() else "\nclass GlassRenderer {"
insert(renderer, class_statement, hook + class_statement)
insert(renderer, '      ctx?.drawImage(source, sx, sy, state.width, state.height, 0, 0, state.width, state.height)\n',
       '''      if (ctx) {
        ctx.drawImage(source, sx, sy, state.width, state.height, 0, 0, state.width, state.height)
        drawBenchmark.canvases++
        if (state.width === 680 || state.width === 360) drawBenchmark.fixed++
      }
''')
insert(renderer, '    if (source instanceof ImageBitmap) source.close()\n',
       '''    if (source instanceof ImageBitmap) source.close()
    drawBenchmark.batches++
    drawBenchmark.time = performance.timeOrigin + performance.now()
    if (typeof document !== "undefined") {
      benchmarkGlobal.__glassDrawTotals = drawBenchmark
    } else if (drawBenchmark.time - drawBenchmark.lastReport >= 250) {
      drawBenchmark.lastReport = drawBenchmark.time
      globalThis.postMessage({ type: "__glassDrawTotals", totals: drawBenchmark })
    }
''')

client = root / "worker-client.ts"
if client.exists():
    insert(client, '      if (data.type === "drew") {',
           '''      const stats = data as unknown as { type: string; totals?: unknown }
      if (stats.type === "__glassDrawTotals") {
        Object.assign(globalThis, { __glassDrawTotals: stats.totals })
        return
      }
      if (data.type === "drew") {''')
