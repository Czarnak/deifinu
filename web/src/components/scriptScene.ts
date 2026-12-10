import { readScriptItemValue, scriptItemWritableFields } from "../render/normalize";
import type { RenderItem, RenderScreen } from "../render/normalize";
import type { ViewNode, ViewScene } from "../render/view";
import type { ScriptItemValue } from "../scripts/scriptItemValues";
import type { ScriptItemsSnapshot, ScriptItemSnapshot } from "../scripts/scriptWorkerProtocol";

export const rootScriptInstance = "root";

export interface ScriptScenePlacement {
  readonly key: string;
  readonly screen: RenderScreen;
  readonly rootItemId: string;
  readonly containerId?: string;
  readonly items: readonly ViewNode[];
}

export function scriptScenePlacements(scene: ViewScene | undefined, rootIds: ReadonlyMap<string, string>) {
  const byKey = new Map<string, ScriptScenePlacement>();
  const byNode = new Map<string, ScriptScenePlacement>();
  function visitScreen(screen: RenderScreen, nodes: readonly ViewNode[], sources: readonly string[], containerId?: string) {
    const rootItemId = rootIds.get(screen.sourcePath);
    if (rootItemId === undefined) return;
    const items: ViewNode[] = [];
    const key = containerId === undefined ? rootScriptInstance : JSON.stringify(["window", containerId, ...sources]);
    const placement: ScriptScenePlacement = { key, screen, rootItemId, items, ...(containerId !== undefined && { containerId }) };
    byKey.set(key, placement);
    function visit(children: readonly ViewNode[]): void {
      for (const node of children) {
        items.push(node);
        byNode.set(node.id, placement);
        visit(node.children);
        if (node.item.kind === "window" && node.embed) {
          const nested = node.embed.screen;
          visitScreen(nested, node.embed.nodes, [...sources, nested.sourcePath], node.id);
        }
      }
    }
    visit(nodes);
  }
  if (scene) visitScreen(scene.screen, scene.nodes, [scene.screen.sourcePath]);
  return { byKey, byNode };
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
