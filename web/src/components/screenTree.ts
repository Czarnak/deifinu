import type { ScreenNode } from "../generated/types";
import { booleanValue } from "../render/normalize/values";
import type {
  ViewLayer,
  ViewNode,
  ViewPreview,
  ViewScene,
  ViewVisibility,
} from "../render/view";
import { rootScriptInstance } from "./scriptScene";

export interface IndexedNode {
  node: ScreenNode;
  ancestors: readonly string[];
}

export function indexNodes(root: ScreenNode): IndexedNode[] {
  const nodes: IndexedNode[] = [];
  function visit(node: ScreenNode, ancestors: readonly string[]): void {
    nodes.push({ node, ancestors });
    for (const child of node.children) visit(child, [...ancestors, node.id]);
  }
  visit(root, []);
  return nodes;
}

export function documentTree(
  root: ScreenNode,
  scene: ViewScene | undefined,
  preview: ViewPreview,
) {
  const visibility = new Map(scene?.visibility);
  const rootLayers = new Map<string, string>();
  const layersByOwner = new Map<string, ViewLayer[]>();
  for (const layer of scene?.layers ?? []) {
    if (layer.ownerId === null) {
      rootLayers.set(layer.sourceId, layer.id);
      continue;
    }
    const layers = layersByOwner.get(layer.ownerId) ?? [];
    layers.push(layer);
    layersByOwner.set(layer.ownerId, layers);
  }

  function embeddedNodes(owner: ViewNode | undefined): ScreenNode[] {
    if (!owner?.embed) return [];
    const layers = layersByOwner.get(owner.id);
    const nodes = owner.embed.nodes;
    if (!layers) return nodes.map(embedBranch);
    const byLayer = new Map(
      layers.map((layer) => [layer.id, [] as ScreenNode[]]),
    );
    const unlayered: ScreenNode[] = [];
    for (const node of nodes) {
      const items = node.layerId ? byLayer.get(node.layerId) : undefined;
      (items ?? unlayered).push(embedBranch(node));
    }
    const rootLayers: ScreenNode[] = [];
    for (const layer of layers) {
      const parent = layer.parentLayerId
        ? byLayer.get(layer.parentLayerId)
        : undefined;
      (parent ?? rootLayers).push({
        id: layer.id,
        name: layer.name,
        objectType: "HmiLayerPart",
        kind: "layer",
        visible: layer.visible,
        faceplateType: null,
        properties: {},
        geometry: null,
        children: byLayer.get(layer.id) ?? [],
      });
    }
    return [...rootLayers, ...unlayered];
  }

  function embedBranch(view: ViewNode): ScreenNode {
    const { item } = view;
    return {
      id: view.id,
      name: item.name,
      objectType: item.objectType,
      kind: item.kind === "group" ? "group" : "item",
      visible: view.visible,
      faceplateType: item.faceplate?.type ?? null,
      properties: item.raw,
      geometry: null,
      children: [...view.children.map(embedBranch), ...embeddedNodes(view)],
    };
  }

  function sourceBranch(
    node: ScreenNode,
    parent: ViewVisibility,
    exportedParentVisible: boolean,
  ): ScreenNode {
    const id =
      node.kind === "layer" ? (rootLayers.get(node.id) ?? node.id) : node.id;
    let current = visibility.get(id);
    if (!current) {
      const override = preview.visibility.get(id);
      // The projection's `visible` also accounts for ancestors. Use the exported property to recover local visibility.
      const localVisibility =
        booleanValue(node.properties.Visible) ??
        (node.visible || !exportedParentVisible);
      const own = override ?? (preview.mode === "editor" || localVisibility);
      const hiddenByOverride = parent.hiddenByOverride || override === false;
      current = {
        own,
        visible: parent.visible && own,
        ...(hiddenByOverride ? { hiddenByOverride: true } : {}),
      };
      visibility.set(id, current);
    }
    return {
      ...node,
      id,
      visible: current.visible,
      children: [
        ...node.children.map((child) =>
          sourceBranch(child, current, node.visible),
        ),
        ...embeddedNodes(scene?.byId.get(node.id)),
      ],
    };
  }

  return {
    root: sourceBranch(root, { own: true, visible: true }, true),
    visibility,
  };
}

export function surfaceTreeId(surfaceKey: string, localId: string): string {
  return surfaceKey === rootScriptInstance
    ? localId
    : JSON.stringify(["popup-tree", surfaceKey, localId]);
}
