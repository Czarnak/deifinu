import { expect, it, vi } from "vitest";
import { scriptScenePlacements, snapshotScriptItems } from "../src/components/scriptScene";
import { TagStore } from "../src/render/bindings/tagStore";
import { normalizeScreen } from "../src/render/normalize";
import { buildViewScene } from "../src/render/view/scene";
import { ScriptSession } from "../src/scripts/scriptSession";
import type { ScriptInvocation } from "../src/scripts/scriptWorkerProtocol";
import { workspaceMonitorFixture } from "./workspaceMonitorFixture";

it.each(["Monitor", "Host"])("schedules the off-screen monitor only while its screen is mounted in %s", async (name) => {
  const { views, tables, entries, catalog, monitor } = await workspaceMonitorFixture();
  const screens = views.map((view) => normalizeScreen(view, ["en-US"]));
  const scene = buildViewScene(screens.find((screen) => screen.name === name)!, { screens, faceplates: new Map() }, entries);
  const roots = new Map(views.map((view) => [view.sourcePath, view.root.id]));
  const placements = [...scriptScenePlacements(scene, roots).byKey.values()];
  const placement = placements.find((p) => p.screen.sourcePath === monitor.sourcePath)!;
  const watch = placement.items.find((node) => node.item.id === "watch")!;
  expect(watch.item.box.x).toBeGreaterThan(monitor.width);

  const store = new TagStore(tables);
  const runs: ScriptInvocation[] = [];
  const recordScriptResult = vi.fn<(target: unknown, value: unknown, time: number) => void>();
  const ready = () => Promise.resolve();
  const session = new ScriptSession({
    catalog, store, tables, hasProductionPolicy: () => true, hash: () => Promise.resolve("monitor"),
    trustStore: { read: () => undefined, write: vi.fn() },
    // Stub only the worker boundary. Scene membership, item grants, scheduling and result delivery are real.
    createWorker: (observer) => ({
      initialize: ready, synchronize: ready, load: ready, setPaused: ready,
      dropContext: ready, dropInstance: ready, terminate: vi.fn(),
      invokeScript(invocation) {
        runs.push(invocation);
        observer.onBegin?.({ ...invocation, id: runs.length, kind: "trigger", source: "script" });
        return Promise.resolve({
          ok: true, value: invocation.triggerData?.[0]?.value,
          effects: { writes: [], reads: [], problems: [], traces: [] },
        });
      },
    }),
  });
  session.connect();
  try {
    session.setInstances(placements.map((p) => ({
      key: p.key, sourcePath: p.screen.sourcePath, rootItemId: p.rootItemId, recordScriptResult,
      snapshotItems: (id) => snapshotScriptItems(p, id, "en-US"),
    })));
    await session.requestRun();
    expect(session.getSnapshot().trust).toBe("prompt");
    expect(runs).toHaveLength(0);
    session.answerTrust(true);
    await vi.waitFor(() => expect(recordScriptResult).toHaveBeenCalledOnce());
    const ref = { scope: store.screenScope(monitor.sourcePath), path: "Signal" };
    store.write(ref, true);
    await vi.waitFor(() => expect(recordScriptResult).toHaveBeenCalledTimes(2));
    expect(runs[1]).toMatchObject({
      exportName: "WatchSignal", items: { itemId: watch.id },
      triggerData: [{ name: "Signal", changed: true, value: true }],
    });
    expect(recordScriptResult.mock.calls.map(([, value]) => value)).toEqual([false, true]);

    session.setInstances([]);
    store.write(ref, false);
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    expect(runs).toHaveLength(2);
    expect(session.getSnapshot().problems).toEqual([]);
  } finally {
    session.disconnect();
  }
});
