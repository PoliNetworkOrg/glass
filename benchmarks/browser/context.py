"""Tell the fixture when the renderer loses its WebGL context, in the disposable source archives.

The renderer draws on a canvas that isn't in the page (an OffscreenCanvas, or one in the worker), so the fixture can't
hear its context being lost, and the renderer only stops drawing: a trial would measure glass that no longer updates.
The library loses other contexts on purpose (the capability probe, snapshots), so it is the renderer's own listener that
reports, as `__glassContextLost` on the page.
"""
from pathlib import Path
import sys


def insert(path, target, replacement):
    text = path.read_text()
    count = text.count(target)
    if count > 1:
        raise ValueError(f"{path}: expected at most one matching statement")
    # a revision from before the renderer handled a lost context has nothing to report
    if count == 1:
        path.write_text(text.replace(target, replacement))


root = Path(sys.argv[1]) / "packages/glass/src/3D"
insert(root / "renderer.ts", "      this.lost = true\n", '''      this.lost = true
      if (typeof document !== "undefined") Object.assign(globalThis, { __glassContextLost: true })
      else globalThis.postMessage({ type: "__glassContextLost" })
''')

client = root / "worker-client.ts"
if client.exists():
    insert(client, "    this.worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {\n",
           '''    this.worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if ((data as unknown as { type: string }).type === "__glassContextLost") {
        Object.assign(globalThis, { __glassContextLost: true })
        return
      }
''')
