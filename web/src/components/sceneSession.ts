import { useMemo, useSyncExternalStore } from "react";
import type { BundleEntry } from "../bundle";
import type { ScreenView } from "../generated/types";
import type { LiveResolver } from "../render/bindings";
import {
  firstFlashPhases,
  type FlashPhases,
} from "../render/bindings/flashClock";
import type { TagRef } from "../render/bindings/tagStore";
import type {
  RenderModel,
  RenderScreen,
  ResolveRenderProperties,
} from "../render/normalize";
import { scriptItemWritableFields } from "../render/normalize";
import { buildViewScene, updateViewScene } from "../render/view";
import type {
  ScriptItemOverrides,
  ScriptResults,
  ViewPreview,
  ViewScene,
} from "../render/view";
import { resolveScreen } from "../render/view/faceplateInstances";
import type { ScriptDynamization } from "../scripts/scriptCatalog";
import { normalizeScriptItemWrite } from "../scripts/scriptItemValues";
import type { ScriptItemWrite } from "../scripts/scriptWorkerProtocol";
import { strings } from "../strings";
import {
  rootScriptInstance,
  scriptScenePlacements,
  snapshotScriptItems,
  type ScriptScenePlacement,
} from "./scriptScene";

const scriptUiText = strings.inspector.scripts.uiProblems;
export const scriptInitialPreview: ViewPreview = {
  mode: "editor",
  visibility: new Map(),
};

export function sceneSession(
  renderScreen: RenderScreen | undefined,
  model: RenderModel | undefined,
  entries: ReadonlyMap<string, BundleEntry>,
  rootIds: ReadonlyMap<string, string>,
  resolveProperties?: ResolveRenderProperties,
  live?: LiveResolver,
  surfaceKey = rootScriptInstance,
  tagNamespace = surfaceKey,
) {
  let preview = scriptInitialPreview;
  let scriptOverrides: ScriptItemOverrides = new Map();
  let scriptResults: ScriptResults = new Map();
  let scriptsRunning = false;
  let phases = firstFlashPhases;
  const build = (lastRendered?: ViewScene) =>
    renderScreen && model
      ? buildViewScene(
          renderScreen,
          model,
          entries,
          resolveProperties,
          preview,
          live && {
            resolver: live,
            scriptOverrides,
            scriptResults,
            scriptsRunning,
            phases,
            ...(lastRendered && { lastRendered }),
            ...(surfaceKey !== rootScriptInstance && {
              instanceNamespace: tagNamespace,
            }),
          },
        )
      : undefined;
  let scene = build();
  let scriptScenes = scriptScenePlacements(scene, rootIds, surfaceKey);
  let snapshot: {
    scene: ViewScene | undefined;
    language: string | undefined;
    scriptScenes: ReturnType<typeof scriptScenePlacements>;
    lastUpdateMs?: number;
  } = { scene, language: live?.store.language, scriptScenes };
  let detached = false;
  const listeners = new Set<() => void>();

  function update(refs: readonly TagRef[], dirty: readonly string[] = []) {
    return !detached && scene && model && live
      ? updateViewScene(
          scene,
          model,
          entries,
          preview,
          live,
          refs,
          phases,
          dirty,
          scriptOverrides,
          scriptResults,
        )
      : scene;
  }

  function currentEntries<T extends { sourcePath: string }>(
    entries: ReadonlyMap<string, T>,
  ): ReadonlyMap<string, T> {
    if (!entries.size) return entries;
    const current = new Map(
      [...entries].filter(
        ([id, entry]) =>
          scene?.byId.get(id)?.item.sourcePath === entry.sourcePath,
      ),
    );
    return current.size < entries.size ? current : entries;
  }

  function publish(
    next: ViewScene | undefined,
    elapsed: number | undefined = snapshot.lastUpdateMs,
  ): void {
    if (scene !== next) {
      scene = next;
      scriptScenes = scriptScenePlacements(scene, rootIds, surfaceKey);
      scriptOverrides = currentEntries(
        next?.scriptOverrides ?? scriptOverrides,
      );
      scriptResults = currentEntries(scriptResults);
    }
    snapshot = {
      scene,
      language: live?.store.language,
      scriptScenes,
      ...(elapsed !== undefined && { lastUpdateMs: elapsed }),
    };
    for (const notify of listeners) notify();
  }
  return {
    tagNamespace,
    subscribe: (onChange: () => void) => {
      listeners.add(onChange);
      const unsubscribe =
        live &&
        model &&
        live.store.subscribe((refs) => {
          if (detached) return;
          const start = performance.now();
          const updated = update(refs);
          publish(updated, performance.now() - start);
        });
      return () => {
        if (unsubscribe) unsubscribe();
        listeners.delete(onChange);
      };
    },
    getSnapshot: () => snapshot,
    detach() {
      detached = true;
    },
    setPreview(next: ViewPreview) {
      if (detached || next === preview) return;
      preview = next;
      publish(build(scene));
    },
    setScriptsRunning(next: boolean) {
      if (detached || next === scriptsRunning) return;
      scriptsRunning = next;
      publish(build(scene));
    },
    setPhases(next: FlashPhases) {
      phases = next;
      const updated = update([]);
      if (updated !== scene) publish(updated);
    },
    snapshotItems(key: string, sourcePath: string, itemId: string) {
      const placement = scriptScenes.byKey.get(key);
      if (placement?.screen.sourcePath !== sourcePath) return undefined;
      return snapshotScriptItems(
        placement,
        itemId,
        live?.store.language ?? placement.screen.languages[0] ?? "",
      );
    },
    applyItemWrites(key: string, writes: readonly ScriptItemWrite[]) {
      if (!scene || !model || !live) return;
      const placement = scriptScenes.byKey.get(key);
      if (
        !placement ||
        writes.some(
          ({ nodeId }) => scriptScenes.byNode.get(nodeId) !== placement,
        )
      )
        return;
      const next = new Map(scriptOverrides);
      const dirty = new Set<string>();
      for (const { nodeId, property, value } of writes) {
        next.set(nodeId, {
          sourcePath: placement.screen.sourcePath,
          values: { ...next.get(nodeId)?.values, [property]: value },
        });
        dirty.add(nodeId);
      }
      if (!dirty.size) return;
      scriptOverrides = next;
      publish(update([], [...dirty]));
    },
    changeWindow(key: string, nodeId: string, target: RenderScreen) {
      const owner = scriptScenes.byNode.get(nodeId);
      if (!scene || !model || !live || owner?.key !== key) return;
      const base = scene.byId.get(nodeId);
      if (
        base?.item.kind !== "window" ||
        base.embed?.screen.sourcePath === target.sourcePath
      )
        return;
      const retired = new Set(base.embed?.nodes.map(({ id }) => id));
      for (const id of retired) {
        const node = scene.byId.get(id);
        for (const child of node?.children ?? []) retired.add(child.id);
        for (const child of node?.embed?.nodes ?? []) retired.add(child.id);
      }
      scriptOverrides = new Map(
        [...scriptOverrides].filter(([id]) => !retired.has(id)),
      );
      scriptResults = new Map(
        [...scriptResults].filter(([id]) => !retired.has(id)),
      );
      const screen =
        resolveScreen(model.screens, owner.screen, target.name)?.sourcePath ===
        target.sourcePath
          ? target.name
          : target.sourcePath;
      this.applyItemWrites(key, [
        { nodeId, property: "Screen", value: screen },
      ]);
    },
    recordScriptResult(
      key: string,
      target: ScriptDynamization,
      result: unknown,
      completedAt: number,
    ) {
      const placement = scriptScenes.byKey.get(key);
      const node = placement?.items.find(
        ({ item }) => item.id === target.itemId,
      );
      const property = target.propertyPath.join(".");
      if (!node) {
        if (result !== undefined)
          return scriptUiText.unsupportedDynamization(property);
        return;
      }
      const {
        id,
        item: { sourcePath },
      } = node;
      const applicable =
        property === "Font.Italic" || property === "FillDirection"
          ? Object.hasOwn(node.item.effective, property)
          : target.propertyPath.length === 1 &&
            scriptItemWritableFields(node.item).includes(property);
      const text = property === "Text" || property === "AlternateText";
      const value = applicable
        ? normalizeScriptItemWrite(property, result)
        : undefined;
      const prior = scriptResults.get(id)?.values;
      const effectiveValue =
        applicable && text && result === undefined
          ? ""
          : (value ?? prior?.[property]?.value);
      scriptResults = new Map(scriptResults).set(id, {
        sourcePath,
        values: {
          ...prior,
          [property]: {
            completedAt,
            ...(effectiveValue !== undefined && { value: effectiveValue }),
          },
        },
      });
      const manual = scriptOverrides.get(id);
      if (
        value !== undefined &&
        manual &&
        Object.hasOwn(manual.values, property)
      ) {
        const next = new Map(scriptOverrides);
        const fields = Object.entries(manual.values).filter(
          ([field]) => field !== property,
        );
        if (fields.length)
          next.set(id, { sourcePath, values: Object.fromEntries(fields) });
        else next.delete(id);
        scriptOverrides = next;
      }
      publish(update([], [id]));
      if (result !== undefined && value === undefined) {
        return applicable
          ? scriptUiText.invalidDynamizationResult(property)
          : scriptUiText.unsupportedDynamization(property);
      }
    },
    clearScriptValues() {
      if (!scriptOverrides.size && !scriptResults.size) return;
      const dirty = [
        ...new Set([...scriptOverrides.keys(), ...scriptResults.keys()]),
      ];
      scriptOverrides = new Map();
      scriptResults = new Map();
      publish(update([], dirty));
    },
  };
}

export type SceneSession = ReturnType<typeof sceneSession>;
export type SceneSnapshot = ReturnType<SceneSession["getSnapshot"]>;
export interface OpenPopup {
  key: string;
  path: string;
  screen: ScreenView;
  caption: string;
  left: number;
  top: number;
  hideCloseButton: boolean;
  session: SceneSession;
}
export interface ScriptSurface {
  key: string;
  session: SceneSession;
  snapshot: SceneSnapshot;
}
export type ScriptSurfaces = ReadonlyMap<
  string,
  { surface: ScriptSurface; placement: ScriptScenePlacement }
>;

function popupSnapshotStore(popups: readonly OpenPopup[]) {
  let snapshots: readonly SceneSnapshot[] = popups.map(({ session }) =>
    session.getSnapshot(),
  );
  return {
    subscribe: (notify: () => void) => {
      const unsubscribers = popups.map(({ session }) =>
        session.subscribe(notify),
      );
      return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
    },
    getSnapshot: () => {
      const next = popups.map(({ session }) => session.getSnapshot());
      if (next.some((value, index) => value !== snapshots[index]))
        snapshots = next;
      return snapshots;
    },
  };
}

export function usePopupSnapshots(popups: readonly OpenPopup[]) {
  const store = useMemo(() => popupSnapshotStore(popups), [popups]);
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
}
