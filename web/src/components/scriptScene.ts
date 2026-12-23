import { readScriptItemValue, scriptItemWritableFields } from "../render/normalize";
import type { RenderItem, RenderScreen } from "../render/normalize";
import type { ViewNode, ViewScene } from "../render/view";
import type { ScriptItemValue } from "../scripts/scriptItemValues";
import type { ScriptItemsSnapshot, ScriptItemSnapshot } from "../scripts/scriptWorkerProtocol";

export const rootScriptInstance = "root";

interface ScriptScenePlacementBase {
  readonly key: string;
  readonly screen: RenderScreen;
  readonly rootItemId: string;
  readonly containerId?: string;
  readonly parentKey?: string;
  readonly interfaceTarget?: { readonly parentKey: string; readonly itemId: string };
  readonly items: readonly ViewNode[];
}

type FaceplatePlacement = NonNullable<NonNullable<ViewNode["embed"]>["faceplate"]>;

export type ScriptScenePlacement = ScriptScenePlacementBase & (
  { readonly kind: "screen" } | ({ readonly kind: "faceplate" } & FaceplatePlacement)
);

export function scriptScenePlacements(scene: ViewScene | undefined, rootIds: ReadonlyMap<string, string>, rootKey = rootScriptInstance) {
  const byKey = new Map<string, ScriptScenePlacement>();
  const byNode = new Map<string, ScriptScenePlacement>();
  const byContainer = new Map<string, ScriptScenePlacement>();
  function visitScreen(screen: RenderScreen, nodes: readonly ViewNode[], sources: readonly string[],
    embedding?: { containerId: string; itemId: string; parentKey: string; faceplate?: FaceplatePlacement }) {
    const rootItemId = rootIds.get(screen.sourcePath) ?? (embedding?.faceplate ? screen.sourcePath : undefined);
    if (rootItemId === undefined) return;
    const items: ViewNode[] = [];
    const kind = embedding?.faceplate ? "faceplate" : "screen";
    const key = embedding ? JSON.stringify([rootKey, kind, embedding.containerId, ...sources]) : rootKey;
    const base = { key, screen, rootItemId, items, ...(embedding && { containerId: embedding.containerId, parentKey: embedding.parentKey }) };
    const placement: ScriptScenePlacement = embedding?.faceplate
      ? { ...base, kind: "faceplate", ...embedding.faceplate,
        interfaceTarget: { parentKey: embedding.parentKey, itemId: embedding.itemId } } : { ...base, kind: "screen" };
    byKey.set(key, placement);
    if (embedding) byContainer.set(embedding.containerId, placement);
    function visit(children: readonly ViewNode[]): void {
      for (const node of children) {
        items.push(node);
        byNode.set(node.id, placement);
        visit(node.children);
        if (node.embed && (node.item.kind === "window" || node.embed.faceplate)) {
          const nested = node.embed.screen;
          visitScreen(nested, node.embed.nodes, [...sources, nested.sourcePath], {
            containerId: node.id, itemId: node.item.id, parentKey: key, ...(node.embed.faceplate && { faceplate: node.embed.faceplate }),
          });
        }
      }
    }
    visit(nodes);
  }
  if (scene) visitScreen(scene.screen, scene.nodes, [scene.screen.sourcePath]);
  return { byKey, byNode, byContainer };
}

export function resolveScriptSceneItem(placements: ReadonlyMap<string, ScriptScenePlacement>, originKey: string,
  objectPath: string): { placement: ScriptScenePlacement; node: ViewNode } | undefined {
  const path = uniformScriptObjectPath(objectPath);
  const top = path.startsWith("~/");
  const parts = (top ? path.slice(2) : path).split("/").filter((part) => part !== "" && part !== ".");
  let placement = placements.get(path.startsWith("/") ? rootScriptInstance : originKey);
  if (top) {
    while (placement?.parentKey !== undefined) placement = placements.get(placement.parentKey);
  }
  for (const [index, part] of parts.entries()) {
    if (!placement) return undefined;
    if (part === "..") {
      placement = placement.parentKey === undefined ? undefined : placements.get(placement.parentKey);
      continue;
    }
    const matches = placement.items.filter(({ item }) => item.name === part);
    if (matches.length !== 1) return undefined;
    const [node] = matches;
    if (!node) return undefined;
    if (index === parts.length - 1) return { placement, node };
    const parentKey = placement.key;
    placement = [...placements.values()].find((child) => child.kind === "screen" && child.parentKey === parentKey && child.containerId === node.id);
  }
}

export function uniformScriptObjectPath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function scriptObjectPath(path: string, parent = "/", branchRoot = "/"): string {
  const normalized = uniformScriptObjectPath(path);
  const top = normalized.startsWith("~/");
  const base = top ? branchRoot : normalized.startsWith("/") ? "" : parent;
  const parts = base.split("/").filter(Boolean);
  for (const part of (top ? normalized.slice(2) : normalized).split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  return `/${parts.join("/")}`;
}

const snapshots = new WeakMap<RenderItem, { language: string; fields: Pick<ScriptItemSnapshot, "values" | "writable"> }>();

function snapshotFields(item: RenderItem, language: string): Pick<ScriptItemSnapshot, "values" | "writable"> {
  const cached = snapshots.get(item);
  if (cached?.language === language) return cached.fields;
  const writable = scriptItemWritableFields(item);
  const values: Record<string, ScriptItemValue> = {};
  for (const field of writable) {
    const current = readScriptItemValue(item, field, language);
    if (current !== undefined) values[field] = current;
  }
  const fields = { values, writable };
  snapshots.set(item, { language, fields });
  return fields;
}

export function snapshotScriptItems(placement: ScriptScenePlacement, sourceItemId: string, language: string): ScriptItemsSnapshot {
  let itemId: string | undefined;
  const items = placement.items.map(({ id, item }): ScriptItemSnapshot => {
    if (item.id === sourceItemId) itemId = id;
    return { nodeId: id, name: item.name, ...snapshotFields(item, language) };
  });
  if (sourceItemId === placement.rootItemId) {
    const { screen } = placement;
    itemId = JSON.stringify(["screen", placement.key]);
    items.push({ nodeId: itemId, name: screen.name, named: false, writable: [],
      values: { Visible: screen.rootVisible !== false, Width: screen.width, Height: screen.height } });
  }
  return { screenName: placement.screen.name, items, ...(itemId !== undefined && { itemId }) };
}
