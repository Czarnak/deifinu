import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { readBundle } from "../src/bundle";
import { createLiveResolver } from "../src/render/bindings";
import { TagStore } from "../src/render/bindings/tagStore";
import { normalizeBundle } from "../src/render/normalize";
import { createScenarioReplay } from "../src/render/view/scenarioReplay";
import { buildViewScene, scriptNodeOperable, type ViewNode } from "../src/render/view";

interface NativeItem {
  name: string;
  kind: string;
  address: { id: string; route: unknown[] };
  bounds: number[];
  visible: boolean;
  operable: boolean;
  properties: Record<string, unknown>;
}

export async function compareNativeScenes(executable: string) {
  const folder = fileURLToPath(new URL("../../examples/render-demo.deifinu/", import.meta.url));
  const files = await readdir(folder, { recursive: true, withFileTypes: true });
  const opened = await readBundle(files.filter((file) => file.isFile()).map((file) => {
    const path = join(file.parentPath, file.name);
    return { path: relative(folder, path).replaceAll("\\", "/"), read: () => readFile(path, "utf8"),
      readBytes: async () => Uint8Array.from(await readFile(path)) };
  }));
  if (!opened.ok) throw new Error(opened.errors.join("\n"));
  const { bundle } = opened;
  const model = normalizeBundle(bundle);
  const out = await mkdtemp(join(tmpdir(), "deifinu-scene-"));
  try {
    let count = 0;
    for (const screen of model.screens) {
      for (const { scenario } of bundle.scenarios) {
        const lang = scenario.name === "Faulted" ? "pl-PL" : "en-US";
        const store = new TagStore(bundle.tagTables, lang);
        const resolver = createLiveResolver(store, bundle.lists);
        const replay = createScenarioReplay(model, bundle, store);
        expect((await replay.apply(store.screenScope(screen.sourcePath), scenario)).ok).toBe(true);
        const scene = buildViewScene(screen, model, bundle.entries, undefined, undefined, { resolver });
        const base = join(out, String(++count));
        execFileSync(resolve(executable), ["render", folder, "--screen", screen.name, "--scenario", scenario.name,
          "--language", lang, "--model", "--out", base + ".png"], { timeout: 15_000 });
        const layout = JSON.parse(await readFile(base + ".layout.json", "utf8")) as {
          model: { name: string; language: string; items: NativeItem[] };
        };
        const items = layout.model.items.filter(({ kind }) => !["HmiScreen", "HmiLayerPart"].includes(kind));
        const nodes: ViewNode[] = [];
        function visit(node: ViewNode) {
          nodes.push(node);
          node.children.forEach(visit);
          node.embed?.nodes.forEach(visit);
        }
        scene.nodes.forEach(visit);
        expect(layout.model).toMatchObject({ name: screen.name, language: lang });
        expect(items.map(i => i.name)).toEqual(nodes.map(n => n.item.name));
        expect(items.length).toBeGreaterThan(0);
        for (const [index, node] of nodes.entries()) {
          const native = items[index]!;
          const { item } = node;
          const label = [screen.name, scenario.name, index, item.name].join(" ");
          expect(native.visible, label).toBe(node.visible);
          expect(native.operable, label).toBe(scriptNodeOperable(node));
          if (!native.address.route.length && !item.transform) {
            // The desktop reports world bounds. Web children are relative to the group.
            let { x, y } = item.box;
            let parent = node.parentId;
            while (parent) {
              const ancestor = scene.byId.get(parent)!;
              x += ancestor.item.box.x;
              y += ancestor.item.box.y;
              parent = ancestor.parentId;
            }
            expect(native.bounds, label).toEqual([x, y, item.box.width, item.box.height]);
          }
          if (item.name === "Expression status" || item.name === "Linked panel") {
            expect("#" + (Number(native.properties.BackColor) & 0xFFFFFF).toString(16).padStart(6, "0"), label).toBe(item.style.fill);
          }
          if (item.name === "Localized status" || item.name === "Symbolic status") {
            expect(native.properties.Text, label).toBe(item.text?.["en-US"]);
          }
          if (item.name === "Status symbol") {
            const match = bundle.graphics?.graphics.find(g => "GraphicCollection." + g.name === native.properties.Graphic);
            expect(match, label).toBeDefined();
            expect(match?.file, label).toBe(item.image?.path);
          }
          if (item.name === "Setpoint" || item.name === "Symbolic status") {
            expect(native.properties.ProcessValue, label).toBe(item.field?.value);
          }
        }
      }
    }
    expect(count).toBeGreaterThanOrEqual(10);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}
