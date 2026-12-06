import type { BundleEntry } from "../../bundle";
import type { LiveResolver } from "../bindings";
import type { TagRef } from "../bindings/tagStore";
import { bindingInput, type RenderModel } from "../normalize";
import { buildViewScene, type ViewNode, type ViewScene } from "./scene";

export interface TagUse {
  screenPath: string;
  screenName: string;
  id: string;
  name: string;
}

function related(a: TagRef, b: TagRef): boolean {
  const member = (parent: string, child: string) => child.startsWith(parent + ".") || child.startsWith(parent + "[");
  return a.scope === b.scope && (a.path === b.path || member(a.path, b.path) || member(b.path, a.path));
}

function sourceItem(scene: ViewScene, id: string): ViewNode | undefined {
  let node = scene.byId.get(id);
  while (node && node.id !== node.item.id) {
    if (node.item.dialect !== "faceplate") return undefined;
    node = node.parentId === null ? undefined : scene.byId.get(node.parentId);
  }
  return node;
}

export function findTagUses(model: RenderModel, entries: ReadonlyMap<string, BundleEntry>, resolver: LiveResolver,
  selected: TagRef): TagUse[] {
  const ref = resolver.store.resolve(selected);
  const uses: TagUse[] = [];
  for (const screen of model.screens) {
    const scene = buildViewScene(screen, model, entries, undefined, undefined, { resolver });
    const matches = new Map<string, ViewNode>();
    for (const [id, reads] of scene.dependencies?.byNode ?? []) {
      if (!reads.some((read) => related(read, ref))) continue;
      const source = sourceItem(scene, id);
      if (source) matches.set(source.id, source);
    }

    const scope = resolver.store.screenScope(screen.sourcePath);
    for (const node of scene.byId.values()) {
      const values = node.item.faceplate?.interface;
      if (!values || node.id !== node.item.id || matches.has(node.id)) continue;
      const raw = node.item.raw[".CustomProperties"];
      const names = new Set([...Object.keys(values), ...Object.keys(
        raw && typeof raw === "object" ? raw : {},
      ).map((name) => name.replace(/^\./, ""))]);
      const input = bindingInput(node.item);
      for (const name of names) {
        resolver.readInterface(input, scope, name, Object.hasOwn(values, name) ? values[name] : undefined, undefined,
          (read) => { if (related(read, ref)) matches.set(node.id, node); });
      }
    }
    for (const node of matches.values()) {
      uses.push({ screenPath: screen.sourcePath, screenName: screen.name, id: node.id, name: node.item.name });
    }
  }
  return uses;
}
