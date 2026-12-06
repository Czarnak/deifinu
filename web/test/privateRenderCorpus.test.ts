import { openAsBlob } from "node:fs";
import { extname, join } from "node:path";
import { expect, it } from "vitest";
import { readBundle } from "../src/bundle";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import { createAtRestResolver } from "../src/render/bindings";
import { normalizeBundle, type RenderItem } from "../src/render/normalize";
import { buildViewScene } from "../src/render/view/scene";

const corpus = process.env.DEIFINU_PRIVATE_CORPUS;

function itemCounts(items: readonly RenderItem[]) {
  const counts = { leaves: 0, groups: 0, faceplates: 0 };
  function visit(nodes: readonly RenderItem[]) {
    for (const node of nodes) {
      if (node.kind === "group") counts.groups++;
      else counts.leaves++;
      if (node.kind === "faceplate") counts.faceplates++;
      visit(node.children);
    }
  }
  visit(items);
  return counts;
}

// Set DEIFINU_PRIVATE_CORPUS to the private directory or to the acceptance .deifinu archive.
it.skipIf(!corpus)("opens and expands the offline acceptance archive", async () => {
  if (!corpus) throw new Error("Set DEIFINU_PRIVATE_CORPUS to the private acceptance corpus.");
  const path = extname(corpus).toLowerCase() === ".deifinu" ? corpus : join(corpus, "acceptance", "m1.deifinu");
  const entries = await openAsBlob(path).then(entriesFromArchive).catch(() => {
    throw new Error("Could not read the acceptance .deifinu archive at the configured corpus location.");
  });
  const result = await readBundle(entries);
  // Assert only aggregate data so a failure cannot expose project contents in the test report.
  if (!result.ok) throw new Error(`The acceptance archive produced ${result.errors.length} bundle validation errors.`);
  const { bundle } = result;
  expect(bundle.tagTables.length).toBe(24);
  expect(bundle.sourceDiagnostics.length).toBe(0);
  expect(bundle.inventory?.faceplates?.resolved).toBe(216);
  expect(bundle.inventory?.faceplates?.missing).toBe(0);
  expect(bundle.inventory?.faceplates?.conflicts).toBe(0);

  const resolver = createAtRestResolver(bundle.tagTables);
  const model = normalizeBundle(bundle, resolver);
  expect(model.screens.length).toBe(2);
  const screens = model.screens.map((screen) => ({ screen, counts: itemCounts(screen.items) }));
  const detail = screens.find(({ counts }) => counts.faceplates > 0);
  const overview = screens.find(({ counts }) => counts.faceplates === 0);
  if (!detail || !overview) throw new Error("The archive must have an overview and a screen with faceplates.");
  expect(overview.counts).toEqual({ leaves: 108, groups: 0, faceplates: 0 });
  expect(detail.counts).toEqual({ leaves: 350, groups: 4, faceplates: 216 });

  const scene = buildViewScene(overview.screen, model, bundle.entries, resolver);
  const windows = [...scene.byId.values()].filter(({ item }) => item.kind === "window");
  expect(windows.length).toBe(1);
  expect(windows[0]?.embed?.screen === detail.screen).toBe(true);
  const instances = [...scene.byId.values()].filter(({ item }) => item.kind === "faceplate");
  expect(instances.length).toBe(216);
  expect(instances.filter(({ embed, visible, placeholder }) => visible && embed?.nodes.length && !placeholder).length).toBe(216);
});
