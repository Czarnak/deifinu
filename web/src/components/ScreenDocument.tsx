import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  BundleEntry,
  BundleFaceplate,
  BundleScenario,
  BundleSourceDiagnostic,
  BundleTagTable,
} from "../bundle";
import type { CatalogueSourceProfile } from "../editor/catalogue";
import { workspaceScreen } from "../editor/workspaceFindings";
import { containsBox, workspaceBounds, type Size } from "../editor/workspaceGeometry";
import type { Bundle, ScreenNode, ScreenView } from "../generated/types";
import type { LiveResolver } from "../render/bindings";
import { useFlashClock } from "../render/bindings/flashClock";
import type { TagRef, WriteResult } from "../render/bindings/tagStore";
import type { RenderModel } from "../render/normalize";
import { retirePopupTagScopes, ScreenScene, scriptNodeOperable } from "../render/view";
import type {
  ScreenSceneFocusRequest,
  ScriptSceneEvent,
  ViewIssue,
  ViewNode,
  ViewPreview,
  ViewPreviewMode,
} from "../render/view";
import type { ScenarioReplay } from "../render/view/scenarioReplay";
import { findTagUses } from "../render/view/tagUsage";
import type { ScriptApiTarget } from "../scripts/scriptApiInventory";
import type {
  ScriptCatalog,
  ScriptDynamization,
  ScriptEvent,
} from "../scripts/scriptCatalog";
import type {
  ScriptFaceplateInstance,
  ScriptProblemTarget,
  ScriptScreenInstance,
  ScriptSession,
  ScriptTraceEntry,
} from "../scripts/scriptSession";
import type { ScriptItemWrite } from "../scripts/scriptWorkerProtocol";
import { strings } from "../strings";
import { ControlEventInputs } from "./ControlEventInputs";
import { LayersIcon, TagIcon } from "./Icons";
import { ObjectBranch } from "./ObjectBranch";
import { Properties } from "./Properties";
import { RenderProblems, type ScriptProblemRow } from "./RenderProblems";
import { RenderViewport } from "./RenderViewport";
import {
  scriptInitialPreview,
  usePopupSnapshots,
  type OpenPopup,
  type SceneSession,
  type ScriptSurface,
} from "./sceneSession";
import { documentTree, indexNodes, surfaceTreeId, type IndexedNode } from "./screenTree";
import { ScriptPopupLayer, type ScriptPopupSurface } from "./ScriptPopupLayer";
import { rootScriptInstance, type ScriptScenePlacement } from "./scriptScene";
import { ScriptTracePanel } from "./ScriptTracePanel";
import { SimulatorControls, SimulatorWriteLog } from "./SimulatorControls";
import { TagsPanel } from "./TagsPanel";
import { TagUses, type TagUse } from "./TagUses";
import { Wireframe } from "./Wireframe";

const text = strings.inspector;
const scriptUiText = text.scripts.uiProblems;
const noScriptRoles: readonly string[] = [];

// Use the original screen index, including older bundles with items directly under the root.
// Tag and script updates change the live scene without changing these authored bounds.
const DiagnosticOutliers = memo(function DiagnosticOutliers({
  screen, sourceNodes, width, height,
}: Size & { screen: ScreenView; sourceNodes: readonly IndexedNode[] }) {
  const corrected = workspaceScreen(screen);
  const nodes = corrected === screen ? sourceNodes : indexNodes(corrected.root);
  const area = workspaceBounds({ width, height });
  const names = new Map<string, string>();
  const rows = [];
  for (const { node, ancestors } of nodes) {
    if (node.kind === "layer" || node.kind === "group") names.set(node.id, node.name);
    if (node.kind !== "item" && node.kind !== "group") continue;
    if (!node.geometry || containsBox(area, node.geometry)) continue;
    const path = [...ancestors.map((id) => names.get(id)), node.name].filter(Boolean).join(" / ");
    const { x, y, width: w, height: h } = node.geometry;
    rows.push(
      <li key={node.id}>{path} · ({x}, {y}), {w} × {h} px</li>,
    );
  }
  if (!rows.length) return null;
  return (
    <details className="screen-inspector__diagnostics" style={{ paddingInline: "0.8rem", overflowWrap: "anywhere" }}>
      <summary>Beyond diagnostic workspace ({rows.length})</summary>
      <p>These objects extend beyond the 3 × 3 workspace and cannot be fully revealed at their authored positions.</p>
      <ul aria-label="Original object bounds" tabIndex={0} style={{ maxHeight: "10rem", overflow: "auto" }}>
        {rows}
      </ul>
    </details>
  );
});

export function ScreenDocument({
  screen,
  session,
  faceplates,
  model,
  entries,
  sourceIssues,
  scriptCatalog,
  scriptSession,
  scriptRunning,
  scriptPausing,
  scriptProblems,
  stoppedProblemIds,
  scriptTrace,
  navigateToScript,
  live,
  tagTables,
  popups,
  onClosePopup,
  scriptFocus,
  loginRequest,
  onDismissLogin,
  previewMode,
  setPreviewMode,
  paused,
  setPaused,
  scenarios,
  scenarioReplay,
  schemaVersion,
  catalogueSource,
  requestedItem,
  navigate,
}: {
  screen: ScreenView;
  session: SceneSession;
  faceplates: ReadonlyMap<string, BundleFaceplate>;
  model: RenderModel | undefined;
  entries: ReadonlyMap<string, BundleEntry>;
  sourceIssues: readonly BundleSourceDiagnostic[];
  scriptCatalog: ScriptCatalog | undefined;
  scriptSession: ScriptSession | undefined;
  scriptRunning: boolean;
  scriptPausing: boolean;
  scriptProblems: readonly ScriptProblemRow[];
  stoppedProblemIds: ReadonlySet<string>;
  scriptTrace: readonly ScriptTraceEntry[] | undefined;
  navigateToScript: (target: ScriptApiTarget) => void;
  live: LiveResolver | undefined;
  tagTables: readonly BundleTagTable[];
  popups: readonly OpenPopup[];
  onClosePopup: (key: string) => void;
  scriptFocus:
    { surfaceKey: string; request: ScreenSceneFocusRequest } | undefined;
  loginRequest: object | undefined;
  onDismissLogin: (request: object) => void;
  previewMode: ViewPreviewMode;
  setPreviewMode: (mode: ViewPreviewMode) => void;
  paused: boolean;
  setPaused: (paused: boolean) => void;
  scenarios: readonly BundleScenario[];
  scenarioReplay?: ScenarioReplay | undefined;
  schemaVersion: Bundle["schemaVersion"];
  catalogueSource: CatalogueSourceProfile | null;
  requestedItem?: { id: string } | undefined;
  navigate: (use: TagUse) => void;
}) {
  const [outside, setOutside] = useState<{ session: SceneSession; scripts?: ScriptSession | undefined }>();
  const showOutside = outside?.session === session && outside.scripts === scriptSession;
  if (outside && !showOutside) setOutside(undefined);
  const [visibilityOverrides, setVisibilityOverrides] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());
  const preview = useMemo(
    (): ViewPreview => ({ mode: previewMode, visibility: visibilityOverrides }),
    [previewMode, visibilityOverrides],
  );
  const snapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const {
    scene,
    language: bundleLanguage,
    lastUpdateMs,
    scriptScenes,
  } = snapshot;
  const popupSnapshots = usePopupSnapshots(popups);
  const surfaces = useMemo(
    (): ScriptSurface[] => [
      { key: rootScriptInstance, session, snapshot },
      ...popups.map(({ key, session }, index) => ({
        key,
        session,
        snapshot: popupSnapshots[index]!,
      })),
    ],
    [session, snapshot, popups, popupSnapshots],
  );
  const scriptSurfaces = useMemo(
    () =>
      new Map(
        surfaces.flatMap((surface) =>
          [...surface.snapshot.scriptScenes.byKey].map(
            ([key, placement]) => [key, { surface, placement }] as const,
          ),
        ),
      ),
    [surfaces],
  );
  useLayoutEffect(() => session.setPreview(preview), [session, preview]);
  useLayoutEffect(() => {
    session.setScriptsRunning(scriptRunning);
    for (const popup of popups) popup.session.setScriptsRunning(scriptRunning);
  }, [session, popups, scriptRunning]);
  useLayoutEffect(() => {
    if (!scriptSession) return;
    const instances = [...scriptSurfaces.values()].map(
      ({
        surface,
        placement,
      }): ScriptScreenInstance | ScriptFaceplateInstance => {
        const { key, screen, rootItemId } = placement;
        const base = {
          key,
          sourcePath: screen.sourcePath,
          rootItemId,
          ...(surface.key !== rootScriptInstance && {
            mountIdentity: surface.session.tagNamespace,
          }),
          snapshotItems: (itemId: string) =>
            surface.session.snapshotItems(key, screen.sourcePath, itemId),
          applyItemWrites: (writes: readonly ScriptItemWrite[]) =>
            surface.session.applyItemWrites(key, writes),
          recordScriptResult: (
            target: ScriptDynamization,
            result: unknown,
            completedAt: number,
          ) =>
            surface.session.recordScriptResult(
              key,
              target,
              result,
              completedAt,
            ),
        };
        if (placement.kind === "faceplate")
          return {
            ...base,
            kind: "faceplate",
            tagScope: placement.tagScope,
            ...(placement.interfaceTarget && {
              interfaceTarget: placement.interfaceTarget,
            }),
            snapshotProperties: placement.snapshotProperties,
          };
        return {
          ...base,
          ...(live &&
            key === surface.key &&
            key !== rootScriptInstance && {
              onRetired: () =>
                retirePopupTagScopes(live.store, surface.session.tagNamespace),
            }),
        };
      },
    );
    if (!scriptSurfaces.has(rootScriptInstance))
      instances.unshift({
        key: rootScriptInstance,
        sourcePath: screen.sourcePath,
        rootItemId: screen.root.id,
      });
    scriptSession.setInstances(instances);
  }, [scriptSession, scriptSurfaces, screen.root.id, screen.sourcePath, live]);
  const flashing = surfaces.some(
    ({ snapshot }) => (snapshot.scene?.dependencies?.byFlash.size ?? 0) > 0,
  );
  const { phases, reducedMotion } = useFlashClock(flashing, paused);
  useEffect(() => {
    session.setPhases(phases);
    for (const popup of popups) popup.session.setPhases(phases);
  }, [session, popups, phases]);
  const { root, visibility } = useMemo(
    () => documentTree(screen.root, scene, preview),
    [screen.root, scene, preview],
  );
  const indexedRoot = useMemo(() => indexNodes(root), [root]);
  const popupPreviews = useMemo(
    () =>
      popups.map(({ key, session }) => {
        const visibility = new Map<string, boolean>();
        const prefix = JSON.stringify(["popup-tree", key]).slice(0, -1) + ",";
        for (const [id, shown] of visibilityOverrides) {
          if (!id.startsWith(prefix) || !id.endsWith("]")) continue;
          const local = id.slice(prefix.length, -1);
          try {
            const key: unknown = JSON.parse(local);
            if (typeof key === "string") visibility.set(key, shown);
          } catch {
            /* An ordinary root item ID can contain punctuation. */
          }
        }
        return { session, preview: { mode: previewMode, visibility } };
      }),
    [popups, previewMode, visibilityOverrides],
  );
  useLayoutEffect(() => {
    for (const { session, preview } of popupPreviews)
      session.setPreview(preview);
  }, [popupPreviews]);
  const popupTrees = useMemo(
    () =>
      popups.map((popup, index) => {
        const popupPreview =
          popupPreviews[index]?.preview ?? scriptInitialPreview;
        const { root, visibility } = documentTree(
          popup.screen.root,
          popupSnapshots[index]?.scene,
          popupPreview,
        );
        const localIds = new Map<string, string>();
        function namespace(node: ScreenNode): ScreenNode {
          const id = surfaceTreeId(popup.key, node.id);
          localIds.set(id, node.id);
          return { ...node, id, children: node.children.map(namespace) };
        }
        const namedRoot = namespace({
          ...root,
          name: popup.caption || root.name,
        });
        const namespacedVisibility = new Map(
          [...visibility].map(([id, value]) => [
            surfaceTreeId(popup.key, id),
            value,
          ]),
        );
        return {
          popup,
          root: namedRoot,
          localIds,
          visibility: namespacedVisibility,
          snapshot: popupSnapshots[index]!,
        };
      }),
    [popups, popupSnapshots, popupPreviews],
  );
  const indexed = useMemo(
    () => [
      ...indexedRoot,
      ...popupTrees.flatMap(({ root }) => indexNodes(root)),
    ],
    [indexedRoot, popupTrees],
  );
  const sourceNodes = useMemo(() => indexNodes(screen.root), [screen.root]);
  const treeById = useMemo(
    () => new Map(indexed.map((entry) => [entry.node.id, entry])),
    [indexed],
  );
  const [selectedId, setSelectedId] = useState(
    requestedItem?.id ?? screen.root.id,
  );
  const [expanded, setExpanded] = useState(
    () =>
      new Set([
        ...indexed
          .filter(({ node }) => node.kind === "screen" || node.kind === "layer")
          .map(({ node }) => node.id),
        ...(treeById.get(requestedItem?.id ?? screen.root.id)?.ancestors ?? []),
      ]),
  );
  const [showHidden, setShowHidden] = useState(false);
  const [sidebar, setSidebar] = useState<"objects" | "tags">("objects");
  const [selectedTag, setSelectedTag] = useState<TagRef>();
  const [usage, setUsage] = useState<{
    tag: TagRef;
    uses: readonly TagUse[];
  }>();
  const outlineHidden = previewMode === "at-rest" && showHidden;
  const [wireframe, setWireframe] = useState(false);
  const [highlightFallbacks, setHighlightFallbacks] = useState(false);
  const [stretchEmbeds, setStretchEmbeds] = useState(false);
  const [language, setLanguage] = useState<string>();
  const [imageIssues, setImageIssues] = useState<readonly ViewIssue[]>([]);
  const [reveal, setReveal] = useState<{ id: string } | null>(
    requestedItem ?? null,
  );
  const [appliedRequest, setAppliedRequest] = useState(requestedItem);
  const [problemRequest, setProblemRequest] = useState<{ id: string }>();
  if (appliedRequest !== requestedItem) {
    setAppliedRequest(requestedItem);
    if (requestedItem) {
      setSidebar("objects");
      setSelectedId(requestedItem.id);
      const ancestors = treeById.get(requestedItem.id)?.ancestors ?? [];
      setExpanded((previous) => new Set([...previous, ...ancestors]));
      setReveal(requestedItem);
    }
  }
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const tree = useRef<HTMLDivElement>(null);
  const selected = treeById.get(selectedId)?.node ?? root;
  const selectedPopup = popupTrees.find(({ localIds }) =>
    localIds.has(selected.id),
  );
  const selectedScene = selectedPopup ? selectedPopup.snapshot.scene : scene;
  const selectedLocalId =
    selectedPopup?.localIds.get(selected.id) ?? selected.id;
  const selectedScreen = selectedPopup?.popup.screen ?? screen;
  const selectedView = selectedScene?.byId.get(selectedLocalId);
  const selectedSurface = selectedPopup?.popup.session ?? session;
  const selectedPlacement = (
    selectedPopup?.snapshot ?? snapshot
  ).scriptScenes.byNode.get(selectedLocalId);
  const selectedSource =
    selectedView?.item.sourcePath ?? selectedScreen.sourcePath;
  const sourceScripts =
    scriptCatalog?.screens.get(selectedSource) ??
    scriptCatalog?.faceplates.get(selectedSource);
  const sourceItemId = selectedView?.item.id ?? selectedLocalId;
  const definitionPath =
    selectedView?.item.faceplate?.definitionPath ?? selected.faceplate?.path;
  const faceplateScripts = definitionPath
    ? scriptCatalog?.faceplates.get(definitionPath)
    : undefined;
  const selectedEvents = [
    ...(sourceScripts?.events.filter(
      (handler) => handler.itemId === sourceItemId,
    ) ?? []),
    ...(faceplateScripts?.events.filter(
      (handler) => handler.itemId === faceplateScripts.rootItemId,
    ) ?? []),
  ];
  const scriptBadges = useMemo(() => {
    const badges = new Map<string, ScriptProblemRow>();
    for (const problem of scriptProblems) {
      const { target } = problem;
      if (!target || (!problem.stopped && problem.code !== "script-will-stop"))
        continue;
      if (
        problem.stopped &&
        (!target.instanceKey || !stoppedProblemIds.has(problem.id))
      )
        continue;
      const key = JSON.stringify([
        target.sourcePath,
        target.itemId,
        problem.stopped ? target.instanceKey : null,
      ]);
      if (problem.stopped || !badges.has(key)) badges.set(key, problem);
    }
    return badges;
  }, [scriptProblems, stoppedProblemIds]);
  const badge = useCallback(
    (
      path: string,
      itemId: string,
      name: string,
      options: {
        canvas: boolean;
        instanceKey?: string | undefined;
        definitionPath?: string | undefined;
        embedded?: ScriptScenePlacement | undefined;
      },
    ) => {
      const { canvas, instanceKey, definitionPath, embedded } = options;
      const problem =
        (instanceKey &&
          scriptBadges.get(JSON.stringify([path, itemId, instanceKey]))) ||
        (embedded?.kind === "faceplate" &&
          scriptBadges.get(
            JSON.stringify([
              embedded.screen.sourcePath,
              embedded.rootItemId,
              embedded.key,
            ]),
          )) ||
        scriptBadges.get(JSON.stringify([path, itemId, null])) ||
        (definitionPath
          ? scriptBadges.get(
              JSON.stringify([definitionPath, definitionPath, null]),
            )
          : undefined);
      if (!problem) return null;
      const label = problem.stopped
        ? text.scripts.stopped
        : text.scripts.willStop;
      return (
        <button
          type="button"
          data-script-badge={problem.stopped ? "stopped" : "warning"}
          className={`screen-inspector__script-badge${canvas ? " screen-inspector__script-badge--canvas" : ""}`}
          aria-label={text.scripts.openProblem(name, label)}
          title={label}
          onClick={(event) => {
            event.stopPropagation();
            setProblemRequest({ id: problem.id });
          }}
        >
          <span aria-hidden="true">!</span>
        </button>
      );
    },
    [scriptBadges],
  );
  const renderSurfaceBadge = useCallback(
    (surface: SceneSession, { id, item }: ViewNode) => {
      const { scriptScenes } = surface.getSnapshot();
      return badge(item.sourcePath, item.id, item.name, {
        canvas: true,
        definitionPath: item.faceplate?.definitionPath,
        instanceKey: scriptScenes.byNode.get(id)?.key,
        embedded: scriptScenes.byContainer.get(id),
      });
    },
    [badge],
  );
  const renderCanvasBadge = useCallback(
    (node: ViewNode) => renderSurfaceBadge(session, node),
    [renderSurfaceBadge, session],
  );
  const counts = useMemo(() => {
    const items = sourceNodes.filter(({ node }) => node.kind === "item");
    const groups = sourceNodes.filter(({ node }) => node.kind === "group");
    const references = items.filter(({ node }) => node.faceplateType !== null);
    const hasResolution = references.some(
      ({ node }) => node.faceplate !== undefined,
    );
    const resolved = references.filter(
      ({ node }) =>
        node.faceplate?.status === "resolved" &&
        node.faceplate.path !== null &&
        faceplates.has(node.faceplate.path),
    );
    const drawn = references.filter(({ node }) => {
      const render = scene?.byId.get(node.id);
      return render?.visible && render.embed;
    }).length;
    return {
      items: items.length,
      groups: groups.length,
      references: references.length,
      hasResolution,
      resolved: resolved.length,
      drawn,
    };
  }, [sourceNodes, faceplates, scene]);

  useEffect(() => {
    if (!reveal || !tree.current) return;
    const row = rows.current.get(reveal.id);
    if (!row) return;
    if (reveal === requestedItem) row.focus();
    const frame = tree.current.getBoundingClientRect();
    const button = row.getBoundingClientRect();
    if (button.top < frame.top)
      tree.current.scrollTop += button.top - frame.top;
    if (button.bottom > frame.bottom)
      tree.current.scrollTop += button.bottom - frame.bottom;
  }, [reveal, requestedItem]);

  function toggle(id: string): void {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function setObjectVisibility(id: string, shown: boolean): void {
    setVisibilityOverrides((previous) => new Map(previous).set(id, shown));
  }

  const selectionTree = useRef({ treeById, rootId: root.id });
  useLayoutEffect(() => {
    selectionTree.current = { treeById, rootId: root.id };
  }, [treeById, root.id]);
  const selectRenderItem = useCallback((id: string) => {
    const { treeById: nodes, rootId } = selectionTree.current;
    const entry = nodes.get(id) ?? nodes.get(rootId);
    if (!entry) return;
    setSelectedId(entry.node.id);
    setExpanded((previous) => new Set([...previous, ...entry.ancestors]));
    setReveal({ id: entry.node.id });
  }, []);

  const writeTag = useCallback(
    (ref: TagRef, value: string): WriteResult & { changed?: boolean } => {
      if (!live) return { ok: false, error: scriptUiText.noTagSimulator };
      const previous = live.store.read(ref)?.value;
      const result = live.store.write(ref, value, "io-field");
      return result.ok
        ? {
            ...result,
            changed: !Object.is(previous, live.store.read(ref)?.value),
          }
        : result;
    },
    [live],
  );
  const dispatchScriptEvent = useCallback(
    (surface: SceneSession, id: string, event: ScriptSceneEvent): void => {
      if (scriptPausing || !scriptSession) return;
      const { scene, scriptScenes } = surface.getSnapshot();
      const item = scene?.byId.get(id)?.item;
      const placement = scriptScenes.byNode.get(id);
      if (!item || !placement) return;
      if (event.name === "InputFinished") {
        const state = live?.store.read(event.ref);
        if (state)
          scriptSession.invokeEvent(placement.key, item.id, event.name, [
            state.value,
          ]);
      } else {
        scriptSession.invokeEvent(
          placement.key,
          item.id,
          event.name,
          event.args,
        );
        const embedded = scriptScenes.byContainer.get(id);
        if (embedded?.kind === "faceplate")
          scriptSession.invokeEvent(
            embedded.key,
            embedded.rootItemId,
            event.name,
            event.args,
          );
      }
    },
    [live, scriptPausing, scriptSession],
  );
  const onScriptEvent = useCallback(
    (id: string, event: ScriptSceneEvent) =>
      dispatchScriptEvent(session, id, event),
    [dispatchScriptEvent, session],
  );
  const isScriptFocusTarget = useCallback(
    ({ item, embed }: ViewNode, purpose: "navigation" | "keyboard" = "navigation"): boolean => {
      const owner = (
        item.dialect === "faceplate"
          ? scriptCatalog?.faceplates
          : scriptCatalog?.screens
      )?.get(item.sourcePath);
      const faceplate =
        embed?.faceplate &&
        scriptCatalog?.faceplates.get(embed.screen.sourcePath);
      function hasFocusHandler(
        events: readonly ScriptEvent[] | undefined,
        itemId: string,
      ): boolean {
        return (
          events?.some(
            (event) =>
              event.itemId === itemId &&
              (event.event === "KeyDown" ||
                event.event === "KeyUp" ||
                (purpose === "navigation" &&
                  (event.event === "Activated" ||
                    event.event === "Deactivated" ||
                    event.event === "Tapped"))),
          ) === true
        );
      }
      return (
        hasFocusHandler(owner?.events, item.id) ||
        (faceplate !== undefined &&
          hasFocusHandler(faceplate.events, faceplate.rootItemId))
      );
    },
    [scriptCatalog],
  );
  function navigateToProblem(target: ScriptProblemTarget): void {
    const entry = target.instanceKey && scriptSurfaces.get(target.instanceKey);
    if (entry && entry.placement.screen.sourcePath === target.sourcePath) {
      const { placement, surface } = entry;
      const id =
        target.itemId === placement.rootItemId
          ? (placement.containerId ?? placement.rootItemId)
          : placement.items.find(({ item }) => item.id === target.itemId)?.id;
      if (id !== undefined) {
        selectRenderItem(surfaceTreeId(surface.key, id));
        return;
      }
    }
    navigateToScript(target);
  }
  const scope = live?.store.screenScope(screen.sourcePath) ?? "";

  const reportImageIssues = useCallback((issues: readonly ViewIssue[]) => {
    setImageIssues((previous) =>
      previous.length === issues.length &&
      issues.every((issue, index) => {
        const prior = previous[index];
        return (
          prior?.selectionId === issue.selectionId &&
          prior.code === issue.code &&
          prior.property === issue.property &&
          prior.detail === issue.detail
        );
      })
        ? previous
        : issues,
    );
  }, []);
  const currentImageIssues = imageIssues.filter(
    ({ selectionId, detail, property }) => {
      const node = scene?.byId.get(selectionId);
      return (
        node?.visible &&
        (property === "AlternateGraphic"
          ? node.item.alternateImage
          : node.item.image
        )?.name === detail
      );
    },
  );

  const activeLanguage =
    bundleLanguage ?? language ?? scene?.screen.languages[0] ?? "";
  const popupInteractions = useMemo(
    () =>
      new Map(
        popups.map(({ key, session: surface }) => [
          key,
          {
            selectItem: (id: string) =>
              selectRenderItem(surfaceTreeId(key, id)),
            onScriptEvent: (id: string, event: ScriptSceneEvent) =>
              dispatchScriptEvent(surface, id, event),
            renderScriptBadge: (node: ViewNode) =>
              renderSurfaceBadge(surface, node),
          },
        ]),
      ),
    [dispatchScriptEvent, popups, renderSurfaceBadge, selectRenderItem],
  );
  const popupCanvases: ScriptPopupSurface[] = popupTrees.flatMap(
    ({ popup, snapshot }) => {
      if (!snapshot.scene) return [];
      const interaction = popupInteractions.get(popup.key)!;
      return [
        {
          key: popup.key,
          sceneKey: popup.session.tagNamespace,
          caption: popup.caption,
          left: popup.left,
          top: popup.top,
          hideCloseButton: popup.hideCloseButton,
          canvas: {
            scene: snapshot.scene,
            language: snapshot.language ?? activeLanguage,
            selection:
              selectedPopup?.popup.key === popup.key ? selectedLocalId : null,
            selectItem: interaction.selectItem,
            highlightFallbacks,
            stretchEmbeds,
            showHidden: outlineHidden,
            onWriteTag: live && writeTag,
            focusRequest:
              scriptFocus?.surfaceKey === popup.key
                ? scriptFocus.request
                : undefined,
            onScriptEvent: scriptRunning
              ? interaction.onScriptEvent
              : undefined,
            isScriptFocusTarget: scriptRunning
              ? isScriptFocusTarget
              : undefined,
            renderScriptBadge:
              scriptBadges.size > 0 ? interaction.renderScriptBadge : undefined,
          },
        },
      ];
    },
  );
  const wireframeView = (overlay: boolean) => (
    <Wireframe
      screen={screen}
      nodes={indexedRoot}
      visibility={visibility}
      selected={selected}
      showHidden={outlineHidden}
      overlay={overlay}
      onSelect={({ node }) => selectRenderItem(node.id)}
    />
  );

  return (
    <>
      <div className="screen-inspector__view-controls">
        <p className="muted">
          {text.counts(counts.items, counts.groups, counts.references)}
          {scene && counts.references > 0 ? (
            <>
              {" "}
              · {text.render.faceplatesDrawn(counts.drawn, counts.references)}
            </>
          ) : (
            counts.hasResolution && <> · {text.resolved(counts.resolved)}</>
          )}
        </p>
        <label>
          {text.preview}
          <select
            aria-label={text.preview}
            value={previewMode}
            disabled={scriptRunning}
            onChange={(event) =>
              setPreviewMode(
                event.currentTarget.value === "at-rest" ? "at-rest" : "editor",
              )
            }
          >
            <option value="editor">{text.editor}</option>
            <option value="at-rest">{text.atRest}</option>
          </select>
        </label>
        {visibilityOverrides.size > 0 && (
          <button
            type="button"
            onClick={() => setVisibilityOverrides(new Map())}
          >
            {text.resetVisibility}
          </button>
        )}
        {previewMode === "at-rest" && (
          <label>
            <input
              type="checkbox"
              checked={showHidden}
              onChange={(event) => setShowHidden(event.currentTarget.checked)}
            />
            {text.showHidden}
          </label>
        )}
        {scene && (
          <>
            {flashing &&
              (reducedMotion ? (
                <span className="muted">Flashing paused by reduced motion</span>
              ) : (
                <button
                  type="button"
                  aria-pressed={paused}
                  onClick={() => setPaused(!paused)}
                >
                  Pause flashing
                </button>
              ))}
            {scene.screen.languages.length > 0 && (
              <label>
                {text.render.language}
                <select
                  aria-label={text.render.language}
                  value={activeLanguage}
                  onChange={(event) => {
                    if (live) live.store.setLanguage(event.currentTarget.value);
                    else setLanguage(event.currentTarget.value);
                  }}
                >
                  {scene.screen.languages.map((culture) => (
                    <option key={culture}>{culture}</option>
                  ))}
                </select>
              </label>
            )}
            <label>
              <input
                type="checkbox"
                checked={wireframe}
                onChange={(event) => setWireframe(event.currentTarget.checked)}
              />
              {text.render.showWireframe}
            </label>
            <label>
              <input
                type="checkbox"
                checked={highlightFallbacks}
                onChange={(event) =>
                  setHighlightFallbacks(event.currentTarget.checked)
                }
              />
              {text.render.highlightFallbacks}
            </label>
            <label>
              <input
                type="checkbox"
                checked={stretchEmbeds}
                onChange={(event) =>
                  setStretchEmbeds(event.currentTarget.checked)
                }
              />
              {text.render.stretchEmbeds}
            </label>
          </>
        )}
      </div>
      {live && (
        <SimulatorControls
          key={scope}
          store={live.store}
          scope={scope}
          scenarios={scenarios}
          scenarioReplay={scenarioReplay}
          schemaVersion={schemaVersion}
          lastUpdateMs={lastUpdateMs}
          roleChoices={scriptCatalog?.roleNames ?? noScriptRoles}
          loginRequest={loginRequest}
          onDismissLogin={onDismissLogin}
          onResetScripts={
            scriptSession &&
            (() => {
              for (const { session } of surfaces) session.clearScriptValues();
              scriptSession.resetFromStore();
            })
          }
        />
      )}
      <div className="screen-inspector__layout">
        <section
          className="screen-inspector__panel"
          aria-label={text.objectTree}
        >
          {live ? (
            <div
              className="screen-inspector__property-choices"
              role="group"
              aria-label="Screen sidebar"
            >
              <button
                type="button"
                aria-pressed={sidebar === "objects"}
                onClick={() => setSidebar("objects")}
              >
                <LayersIcon size={14} />
                {text.objects}
              </button>
              <button
                type="button"
                aria-pressed={sidebar === "tags"}
                onClick={() => setSidebar("tags")}
              >
                <TagIcon size={14} />
                Tags
              </button>
            </div>
          ) : (
            <h3>{text.objects}</h3>
          )}
          {sidebar === "tags" && live ? (
            <>
              <TagsPanel
                store={live.store}
                tables={tagTables}
                scope={scope}
                selectedTag={selectedTag}
                onWhereUsed={
                  model
                    ? (tag) =>
                        setUsage({
                          tag,
                          uses: findTagUses(model, entries, live, tag),
                        })
                    : undefined
                }
              />
              {usage && (
                <TagUses
                  {...usage}
                  onClose={() => setUsage(undefined)}
                  onSelect={(use) => {
                    if (use.screenPath === screen.sourcePath) {
                      setSidebar("objects");
                      selectRenderItem(use.id);
                    } else {
                      navigate(use);
                    }
                  }}
                />
              )}
            </>
          ) : (
            <div className="screen-inspector__tree" ref={tree}>
              <ul>
                <ObjectBranch
                  node={root}
                  selected={selected.id}
                  expanded={expanded}
                  visibility={visibility}
                  onSelect={(node) => setSelectedId(node.id)}
                  onToggle={toggle}
                  onVisibility={setObjectVisibility}
                  {...(scriptBadges.size > 0 && {
                    renderBadge: (node: ScreenNode) => {
                      const item = scene?.byId.get(node.id)?.item;
                      const path = item?.sourcePath ?? screen.sourcePath;
                      const itemId = item?.id ?? node.id;
                      return badge(path, itemId, node.name, {
                        canvas: false,
                        definitionPath:
                          item?.faceplate?.definitionPath ??
                          node.faceplate?.path ??
                          undefined,
                        instanceKey:
                          scriptScenes.byNode.get(node.id)?.key ??
                          (node.id === root.id
                            ? rootScriptInstance
                            : undefined),
                        embedded: scriptScenes.byContainer.get(node.id),
                      });
                    },
                  })}
                  onRow={(id, row) => {
                    if (row) rows.current.set(id, row);
                    else rows.current.delete(id);
                  }}
                />
                {popupTrees.map(
                  ({ popup, root, localIds, visibility, snapshot }) => (
                    <ObjectBranch
                      key={popup.key}
                      node={root}
                      selected={selected.id}
                      expanded={expanded}
                      visibility={visibility}
                      onSelect={(node) => setSelectedId(node.id)}
                      onToggle={toggle}
                      onVisibility={setObjectVisibility}
                      {...(scriptBadges.size > 0 && {
                        renderBadge: (node: ScreenNode) => {
                          const id = localIds.get(node.id);
                          const item =
                            id === undefined
                              ? undefined
                              : snapshot.scene?.byId.get(id)?.item;
                          const path =
                            item?.sourcePath ?? popup.screen.sourcePath;
                          return badge(
                            path,
                            item?.id ?? id ?? popup.screen.root.id,
                            node.name,
                            {
                              canvas: false,
                              definitionPath: item?.faceplate?.definitionPath,
                              instanceKey:
                                id === popup.screen.root.id
                                  ? popup.key
                                  : id === undefined
                                    ? undefined
                                    : snapshot.scriptScenes.byNode.get(id)?.key,
                              embedded:
                                id === undefined
                                  ? undefined
                                  : snapshot.scriptScenes.byContainer.get(id),
                            },
                          );
                        },
                      })}
                      onRow={(id, row) => {
                        if (row) rows.current.set(id, row);
                        else rows.current.delete(id);
                      }}
                    />
                  ),
                )}
              </ul>
            </div>
          )}
        </section>
        <section
          className="screen-inspector__panel"
          aria-label={scene ? text.render.heading : text.screenWireframe}
        >
          <h3>{scene ? text.render.heading : text.wireframe}</h3>
          {scene ? (
            <RenderViewport
              width={scene.screen.width}
              height={scene.screen.height}
              showOutside={showOutside}
              onShowOutsideChange={(show) => setOutside(show ? { session, scripts: scriptSession } : undefined)}
              overlay={wireframe ? wireframeView(true) : null}
              foreground={
                <ScriptPopupLayer
                  popups={popupCanvases}
                  onClose={onClosePopup}
                />
              }
            >
              <ScreenScene
                scene={scene}
                exposeRootOverflow={showOutside}
                language={activeLanguage}
                selection={selectedPopup ? null : selected.id}
                selectItem={selectRenderItem}
                highlightFallbacks={highlightFallbacks}
                stretchEmbeds={stretchEmbeds}
                showHidden={outlineHidden}
                onImageIssues={reportImageIssues}
                onWriteTag={live && writeTag}
                renderScriptBadge={
                  scriptBadges.size > 0 ? renderCanvasBadge : undefined
                }
                focusRequest={
                  scriptFocus?.surfaceKey === rootScriptInstance
                    ? scriptFocus.request
                    : undefined
                }
                isScriptFocusTarget={
                  scriptRunning ? isScriptFocusTarget : undefined
                }
                onScriptEvent={scriptRunning ? onScriptEvent : undefined}
              />
            </RenderViewport>
          ) : (
            <div className="screen-inspector__stage">
              {wireframeView(false)}
            </div>
          )}
          {scene && showOutside && (
            <DiagnosticOutliers screen={screen} sourceNodes={sourceNodes} width={scene.screen.width} height={scene.screen.height} />
          )}
        </section>
        <section
          className="screen-inspector__panel"
          aria-label={text.objectProperties}
        >
          <h3>{text.properties}</h3>
          {scriptRunning && scriptSession && selectedView && selectedPlacement &&
            scriptNodeOperable(selectedView) && (
              <ControlEventInputs
                key={JSON.stringify([selectedPlacement.key, selectedLocalId])}
                itemName={selectedView.item.name}
                objectType={selectedView.item.objectType}
                canSimulate={(event) => scriptSession.canSimulateEvent(
                  selectedPlacement.key, selectedView.item.id, event,
                )}
                simulate={(event, args) => {
                  const current = selectedSurface.getSnapshot();
                  const node = current.scene?.byId.get(selectedLocalId);
                  if (!node || !scriptNodeOperable(node) ||
                    node.item.sourcePath !== selectedView.item.sourcePath ||
                    node.item.objectType !== selectedView.item.objectType ||
                    current.scriptScenes.byNode.get(selectedLocalId)?.key !== selectedPlacement.key) return false;
                  return scriptSession.simulateEvent(selectedPlacement.key, node.item.id, event, args);
                }}
              />
            )}
          <Properties
            node={selected}
            catalogueSource={catalogueSource}
            faceplates={faceplates}
            view={selectedView}
            screen={
              selectedLocalId === selectedScreen.root.id
                ? selectedScene?.screen
                : undefined
            }
            events={selectedEvents}
            scriptRuns={
              selectedScene?.scriptResults?.get(selectedLocalId)?.values
            }
            onSelectTag={
              live
                ? (ref) => {
                    setSelectedTag(live.store.resolve(ref));
                    setUsage(undefined);
                    setSidebar("tags");
                  }
                : undefined
            }
          />
        </section>
      </div>
      {scene && (
        <RenderProblems
          scene={scene}
          imageIssues={currentImageIssues}
          selectItem={selectRenderItem}
          sourceIssues={sourceIssues}
          scriptProblems={scriptProblems}
          {...(problemRequest && { problemRequest })}
          navigateScriptProblem={(problem) => {
            if (problem.target) navigateToProblem(problem.target);
          }}
        />
      )}
      {scriptTrace && <ScriptTracePanel entries={scriptTrace} />}
      {live && <SimulatorWriteLog store={live.store} />}
      {screen.diagnostics.length > 0 && (
        <details className="screen-inspector__diagnostics">
          <summary>
            {text.wireframeDiagnostics(screen.diagnostics.length)}
          </summary>
          <ul>
            {screen.diagnostics.map((message, index) => (
              <li key={index}>{message}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
