import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import type { BundleEntry, BundleFaceplate, BundleScenario, BundleTagTable } from "../bundle";
import type { Bundle, ScreenGeometry, ScreenNode, ScreenView } from "../generated/types";
import type { LiveResolver, ScriptResult } from "../render/bindings";
import { firstFlashPhases, useFlashClock, type FlashPhases } from "../render/bindings/flashClock";
import type { TagRef, WriteResult } from "../render/bindings/tagStore";
import type { RenderModel, RenderScreen, ResolveRenderProperties } from "../render/normalize";
import { scriptItemWritableFields } from "../render/normalize";
import { booleanValue } from "../render/normalize/values";
import { buildViewScene, ScreenScene, updateViewScene } from "../render/view";
import type { ScriptItemOverrides, ScriptResults, ScriptSceneEvent, ViewIssue, ViewLayer, ViewNode, ViewPreview, ViewPreviewMode, ViewScene, ViewVisibility } from "../render/view";
import type { ScenarioReplay } from "../render/view/scenarioReplay";
import { findTagUses } from "../render/view/tagUsage";
import type { ScriptApiTarget } from "../scripts/scriptApiInventory";
import type { ScriptCatalog, ScriptDynamization, ScriptEvent } from "../scripts/scriptCatalog";
import { normalizeScriptItemWrite } from "../scripts/scriptItemValues";
import { ScriptSession, type ScriptProblemTarget, type ScriptScreenInstance, type ScriptTraceEntry } from "../scripts/scriptSession";
import type { ScriptItemWrite } from "../scripts/scriptWorkerProtocol";
import { strings } from "../strings";
import { FaceplateDefinition } from "./FaceplateDefinition";
import { RenderProblems, type ScriptProblemRow } from "./RenderProblems";
import { RenderProperties } from "./RenderProperties";
import { RenderViewport } from "./RenderViewport";
import { ScriptInventoryPanel } from "./ScriptInventoryPanel";
import { ScriptRunControls } from "./ScriptRunControls";
import { ScriptTracePanel } from "./ScriptTracePanel";
import { rootScriptInstance, scriptScenePlacements, snapshotScriptItems } from "./scriptScene";
import { SimulatorControls, SimulatorWriteLog } from "./SimulatorControls";
import { TagsPanel } from "./TagsPanel";
import { TagUses, type TagUse } from "./TagUses";
import "./screenInspector.css";

const noFaceplates: ReadonlyMap<string, BundleFaceplate> = new Map();
const noEntries: ReadonlyMap<string, BundleEntry> = new Map();
const noTagTables: readonly BundleTagTable[] = [];
const noScenarios: readonly BundleScenario[] = [];
const noSourceIssues: readonly { path: string; message: string }[] = [];
const text = strings.inspector;
const absentScriptState = () => undefined;
const absentScriptSubscription = () => () => undefined;
const noStoppedScriptProblems: ReadonlySet<string> = new Set();
const scriptInitialPreview: ViewPreview = { mode: "editor", visibility: new Map() };

interface IndexedNode {
  node: ScreenNode;
  ancestors: readonly string[];
}

function indexNodes(root: ScreenNode): IndexedNode[] {
  const nodes: IndexedNode[] = [];
  function visit(node: ScreenNode, ancestors: readonly string[]): void {
    nodes.push({ node, ancestors });
    for (const child of node.children) visit(child, [...ancestors, node.id]);
  }
  visit(root, []);
  return nodes;
}

function documentTree(root: ScreenNode, scene: ViewScene | undefined, preview: ViewPreview) {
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
    const byLayer = new Map(layers.map((layer) => [layer.id, [] as ScreenNode[]]));
    const unlayered: ScreenNode[] = [];
    for (const node of nodes) {
      const items = node.layerId ? byLayer.get(node.layerId) : undefined;
      (items ?? unlayered).push(embedBranch(node));
    }
    const rootLayers: ScreenNode[] = [];
    for (const layer of layers) {
      const parent = layer.parentLayerId ? byLayer.get(layer.parentLayerId) : undefined;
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

  function sourceBranch(node: ScreenNode, parent: ViewVisibility, exportedParentVisible: boolean): ScreenNode {
    const id = node.kind === "layer" ? rootLayers.get(node.id) ?? node.id : node.id;
    let current = visibility.get(id);
    if (!current) {
      const override = preview.visibility.get(id);
      // The projection's `visible` also accounts for ancestors. Use the exported property to recover local visibility.
      const localVisibility = booleanValue(node.properties.Visible) ?? (node.visible || !exportedParentVisible);
      const own = override ?? (preview.mode === "editor" || localVisibility);
      const hiddenByOverride = parent.hiddenByOverride || override === false;
      current = { own, visible: parent.visible && own, ...(hiddenByOverride ? { hiddenByOverride: true } : {}) };
      visibility.set(id, current);
    }
    return {
      ...node,
      id,
      visible: current.visible,
      children: [
        ...node.children.map((child) => sourceBranch(child, current, node.visible)),
        ...embeddedNodes(scene?.byId.get(node.id)),
      ],
    };
  }

  return { root: sourceBranch(root, { own: true, visible: true }, true), visibility };
}

interface ObjectBranchProps {
  node: ScreenNode;
  selected: string;
  expanded: ReadonlySet<string>;
  visibility: ReadonlyMap<string, ViewVisibility>;
  onSelect: (node: ScreenNode) => void;
  onToggle: (id: string) => void;
  onVisibility: (id: string, shown: boolean) => void;
  onRow: (id: string, element: HTMLButtonElement | null) => void;
  renderBadge?: (node: ScreenNode) => ReactNode;
}

function ObjectBranch(props: ObjectBranchProps) {
  const { node, selected, expanded, visibility, onSelect, onToggle, onVisibility, onRow, renderBadge } = props;
  const open = expanded.has(node.id);
  const shown = visibility.get(node.id)?.own ?? node.visible;
  const visibilityLabel = shown ? text.hide(node.name) : text.show(node.name);
  return (
    <li>
      <div className="screen-inspector__row">
        {node.children.length > 0 && (
          <button
            type="button"
            className="screen-inspector__expand"
            aria-expanded={open}
            aria-label={open ? text.collapse(node.name) : text.expand(node.name)}
            onClick={() => onToggle(node.id)}
          >
            <span aria-hidden="true">{open ? "▾" : "▸"}</span>
          </button>
        )}
        <button
          type="button"
          className="screen-inspector__object"
          title={node.name}
          aria-pressed={selected === node.id}
          data-tree-node={node.id}
          onClick={() => onSelect(node)}
          ref={(element) => onRow(node.id, element)}
        >
          <span className="screen-inspector__object-name">{node.name}</span>
          {!node.visible && <span className="screen-inspector__hidden">{text.hidden}</span>}
        </button>
        {renderBadge?.(node)}
        {node.kind !== "screen" && (
          <button type="button" className="screen-inspector__visibility"
            aria-label={visibilityLabel} title={visibilityLabel} onClick={() => onVisibility(node.id, !shown)}>
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false"
              fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5Z" />
              <circle cx="10" cy="10" r="2" />
              {!shown && <path d="m3 17 14-14" />}
            </svg>
          </button>
        )}
      </div>
      {open && node.children.length > 0 && (
        <ul>
          {node.children.map((child) => (
            <ObjectBranch {...props} node={child} key={child.id} />
          ))}
        </ul>
      )}
    </li>
  );
}

function Shape({ geometry }: { geometry: ScreenGeometry }) {
  const { kind, x, y, width, height, points } = geometry;
  if (kind === "ellipse") {
    return <ellipse cx={x + width / 2} cy={y + height / 2} rx={width / 2} ry={height / 2} />;
  }
  if (points && points.length > 0 && kind !== "box") {
    const path = points.map((point) => String(point.x) + "," + String(point.y)).join(" ");
    return kind === "polygon" ? <polygon points={path} /> : <polyline points={path} />;
  }
  if (kind === "line") return <line x1={x} y1={y} x2={x + width} y2={y + height} />;
  return <rect x={x} y={y} width={width} height={height} />;
}

interface WireframeProps {
  screen: ScreenView;
  nodes: readonly IndexedNode[];
  visibility: ReadonlyMap<string, ViewVisibility>;
  selected: ScreenNode;
  showHidden: boolean;
  onSelect: (entry: IndexedNode) => void;
  overlay?: boolean;
}

function Wireframe({ screen, nodes, visibility, selected, showHidden, onSelect, overlay = false }: WireframeProps) {
  const drawing = useRef<SVGSVGElement>(null);
  const shapes = nodes.filter(({ node }) =>
    (node.kind === "item" || node.kind === "group") && node.geometry &&
      (node.visible || (showHidden && !visibility.get(node.id)?.hiddenByOverride)),
  );
  const selectedIndex = shapes.findIndex(({ node }) => node.id === selected.id);
  const tabbableIndex = Math.max(0, selectedIndex);

  function onKey(event: KeyboardEvent<SVGGElement>, index: number, entry: IndexedNode): void {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelect(entry);
      return;
    }

    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown": next = Math.min(index + 1, shapes.length - 1); break;
      case "ArrowLeft":
      case "ArrowUp": next = Math.max(index - 1, 0); break;
      case "Home": next = 0; break;
      case "End": next = shapes.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const target = shapes.at(next);
    if (target) {
      drawing.current?.querySelector<SVGGElement>('[data-shape-index="' + String(next) + '"]')?.focus();
      onSelect(target);
    }
  }

  return (
    <svg
      ref={drawing}
      className="screen-inspector__canvas"
      viewBox={[0, 0, screen.width, screen.height].join(" ")}
      role="group"
      aria-label={text.wireframeOf(screen.name)}
      aria-hidden={overlay || undefined}
    >
      {shapes.map((entry, index) => {
        const { node } = entry;
        return node.geometry && (
          <g
            key={node.id}
            role={overlay ? undefined : "button"}
            aria-label={overlay ? undefined : text.select(node.name)}
            aria-pressed={overlay ? undefined : selected.id === node.id}
            tabIndex={overlay ? undefined : index === tabbableIndex ? 0 : -1}
            data-wireframe-node={node.id}
            data-shape-index={index}
            data-kind={node.kind}
            data-visible={node.visible}
            className="screen-inspector__shape"
            onClick={overlay ? undefined : () => onSelect(entry)}
            onKeyDown={overlay ? undefined : (event) => onKey(event, index, entry)}
          >
            <title>{node.name}</title>
            <Shape geometry={node.geometry} />
          </g>
        );
      })}
      {selectedIndex >= 0 && selected.geometry && (
        <g className="screen-inspector__highlight" aria-hidden="true">
          <Shape geometry={selected.geometry} />
        </g>
      )}
    </svg>
  );
}

function Properties({ node, faceplates, view, screen, events, scriptRuns, onSelectTag }: {
  node: ScreenNode;
  faceplates: ReadonlyMap<string, BundleFaceplate>;
  view?: ViewNode | undefined;
  screen?: RenderScreen | undefined;
  events?: readonly ScriptEvent[] | undefined;
  scriptRuns?: Readonly<Record<string, ScriptResult>> | undefined;
  onSelectTag?: ((ref: TagRef) => void) | undefined;
}) {
  const [propertyPane, setPropertyPane] = useState<"render" | "export">("render");
  const resolution = node.faceplate;
  const embedded = resolution?.path ? faceplates.get(resolution.path) : undefined;
  const rendered = view !== undefined || screen !== undefined;
  return (
    <div className="screen-inspector__properties">
      <p className="screen-inspector__selected-name" aria-live="polite">{node.name}</p>
      <dl className="screen-inspector__facts">
        <div className="screen-inspector__property">
          <dt>{text.type}</dt>
          <dd><code>{node.objectType}</code></dd>
        </div>
        <div className="screen-inspector__property">
          <dt>{text.effectiveVisibility}</dt>
          <dd>{node.visible ? text.visible : text.hidden}</dd>
        </div>
        {node.faceplateType !== null && (
          <div className="screen-inspector__property">
            <dt>{text.containedType}</dt>
            <dd><code>{node.faceplateType}</code></dd>
          </div>
        )}
        {!rendered && Object.entries(node.properties).map(([name, value]) => (
          <div key={name} className="screen-inspector__property">
            <dt>{name}</dt>
            <dd><pre>{JSON.stringify(value, null, 2)}</pre></dd>
          </div>
        ))}
      </dl>
      {rendered && (
        <>
          <div className="screen-inspector__property-choices" role="group" aria-label={text.properties}>
            <button type="button" aria-pressed={propertyPane === "render"} onClick={() => setPropertyPane("render")}>
              {text.render.model}
            </button>
            <button type="button" aria-pressed={propertyPane === "export"} onClick={() => setPropertyPane("export")}>
              {text.render.exportedProperties}
            </button>
          </div>
          {propertyPane === "render" ? <RenderProperties item={view?.item} screen={screen}
            events={events} scriptRuns={scriptRuns} onSelectTag={onSelectTag} />
            : <pre>{JSON.stringify(node.properties, null, 2)}</pre>}
        </>
      )}
      {!rendered && events?.length ? <RenderProperties events={events} /> : null}
      {!view && node.kind === "item" && node.geometry === null && (
        <p className="muted">{text.noWireframeGeometry}</p>
      )}
      {resolution && (
        <FaceplateDefinition
          key={resolution.path ?? resolution.status}
          resolution={resolution}
          embedded={embedded}
        />
      )}
    </div>
  );
}

function sceneSession(renderScreen: RenderScreen | undefined, model: RenderModel | undefined,
  entries: ReadonlyMap<string, BundleEntry>, rootIds: ReadonlyMap<string, string>,
  resolveProperties?: ResolveRenderProperties, live?: LiveResolver) {
  let preview = scriptInitialPreview;
  let scriptOverrides: ScriptItemOverrides = new Map();
  let scriptResults: ScriptResults = new Map();
  const build = () => renderScreen && model
    ? buildViewScene(renderScreen, model, entries, resolveProperties, preview, live && { resolver: live, scriptOverrides, scriptResults })
    : undefined;
  let scene = build();
  let scriptScenes = scriptScenePlacements(scene, rootIds);
  let snapshot: { scene: ViewScene | undefined; language: string | undefined;
    scriptScenes: ReturnType<typeof scriptScenePlacements>; lastUpdateMs?: number } =
    { scene, language: live?.store.language, scriptScenes };
  let phases = firstFlashPhases;
  const listeners = new Set<() => void>();

  function update(refs: readonly TagRef[], dirty: readonly string[] = []) {
    return scene && model && live
      ? updateViewScene(scene, model, entries, preview, live, refs, phases, dirty, scriptOverrides, scriptResults) : scene;
  }

  function currentEntries<T extends { sourcePath: string }>(entries: ReadonlyMap<string, T>): ReadonlyMap<string, T> {
    if (!entries.size) return entries;
    const current = new Map([...entries].filter(([id, entry]) => scene?.byId.get(id)?.item.sourcePath === entry.sourcePath));
    return current.size < entries.size ? current : entries;
  }

  function publish(next: ViewScene | undefined, elapsed: number | undefined = snapshot.lastUpdateMs): void {
    if (scene !== next) {
      scene = next;
      scriptScenes = scriptScenePlacements(scene, rootIds);
      scriptOverrides = currentEntries(next?.scriptOverrides ?? scriptOverrides);
      scriptResults = currentEntries(scriptResults);
    }
    snapshot = { scene, language: live?.store.language, scriptScenes, ...(elapsed !== undefined && { lastUpdateMs: elapsed }) };
    for (const notify of listeners) notify();
  }
  return {
    subscribe: (onChange: () => void) => {
      listeners.add(onChange);
      const unsubscribe = live && model && live.store.subscribe((refs) => {
        const start = performance.now();
        const updated = update(refs);
        publish(updated, performance.now() - start);
      });
      return () => { if (unsubscribe) unsubscribe(); listeners.delete(onChange); };
    },
    getSnapshot: () => snapshot,
    setPreview(next: ViewPreview) {
      if (next === preview) return;
      preview = next;
      publish(build());
    },
    setPhases(next: FlashPhases) {
      phases = next;
      const updated = update([]);
      if (updated !== scene) publish(updated);
    },
    snapshotItems(key: string, sourcePath: string, itemId: string) {
      const placement = scriptScenes.byKey.get(key);
      if (placement?.screen.sourcePath !== sourcePath) return undefined;
      return snapshotScriptItems(placement, itemId, live?.store.language ?? placement.screen.languages[0] ?? "");
    },
    applyItemWrites(key: string, writes: readonly ScriptItemWrite[]) {
      if (!scene || !model || !live) return;
      const placement = scriptScenes.byKey.get(key);
      if (!placement || writes.some(({ nodeId }) => scriptScenes.byNode.get(nodeId) !== placement)) return;
      const next = new Map(scriptOverrides);
      const dirty = new Set<string>();
      for (const { nodeId, property, value } of writes) {
        next.set(nodeId, { sourcePath: placement.screen.sourcePath, values: { ...next.get(nodeId)?.values, [property]: value } });
        dirty.add(nodeId);
      }
      if (!dirty.size) return;
      scriptOverrides = next;
      publish(update([], [...dirty]));
    },
    recordScriptResult(key: string, target: ScriptDynamization, result: unknown, completedAt: number) {
      const placement = scriptScenes.byKey.get(key);
      const node = placement?.items.find(({ item }) => item.id === target.itemId);
      const property = target.propertyPath.join(".");
      if (!node) {
        if (result !== undefined) return `Unsupported script dynamization property ${property}.`;
        return;
      }
      const { id, item: { sourcePath } } = node;
      const applicable = target.propertyPath.length === 1 && scriptItemWritableFields(node.item).includes(property);
      const value = applicable ? normalizeScriptItemWrite(property, result) : undefined;
      const prior = scriptResults.get(id)?.values;
      const effectiveValue = value ?? prior?.[property]?.value;
      scriptResults = new Map(scriptResults).set(id, { sourcePath,
        values: { ...prior, [property]: { completedAt, ...(effectiveValue !== undefined && { value: effectiveValue }) } } });
      const manual = scriptOverrides.get(id);
      if (value !== undefined && manual && Object.hasOwn(manual.values, property)) {
        const next = new Map(scriptOverrides);
        const fields = Object.entries(manual.values).filter(([field]) => field !== property);
        if (fields.length) next.set(id, { sourcePath, values: Object.fromEntries(fields) });
        else next.delete(id);
        scriptOverrides = next;
      }
      publish(update([], [id]));
      if (result !== undefined && value === undefined) {
        return applicable ? `Invalid script dynamization result for ${property}.`
          : `Unsupported script dynamization property ${property}.`;
      }
    },
    clearScriptValues() {
      if (!scriptOverrides.size && !scriptResults.size) return;
      const dirty = [...new Set([...scriptOverrides.keys(), ...scriptResults.keys()])];
      scriptOverrides = new Map();
      scriptResults = new Map();
      publish(update([], dirty));
    },
  };
}

function ScreenDocument({ screen, screenRootIds, faceplates, model, entries, sourceIssues, scriptCatalog, scriptSession, scriptRunning, scriptPausing,
  scriptProblems, stoppedProblemIds, scriptTrace, navigateToScript, resolveProperties, live, tagTables,
  previewMode, setPreviewMode, paused, setPaused, scenarios, scenarioReplay, schemaVersion, requestedItem, navigate }: {
  screen: ScreenView;
  screenRootIds: ReadonlyMap<string, string>;
  faceplates: ReadonlyMap<string, BundleFaceplate>;
  model: RenderModel | undefined;
  entries: ReadonlyMap<string, BundleEntry>;
  sourceIssues: readonly { path: string; message: string }[];
  scriptCatalog: ScriptCatalog | undefined;
  scriptSession: ScriptSession | undefined;
  scriptRunning: boolean;
  scriptPausing: boolean;
  scriptProblems: readonly ScriptProblemRow[];
  stoppedProblemIds: ReadonlySet<string>;
  scriptTrace: readonly ScriptTraceEntry[] | undefined;
  navigateToScript: (target: ScriptApiTarget) => void;
  resolveProperties: ResolveRenderProperties | undefined;
  live: LiveResolver | undefined;
  tagTables: readonly BundleTagTable[];
  previewMode: ViewPreviewMode;
  setPreviewMode: (mode: ViewPreviewMode) => void;
  paused: boolean;
  setPaused: (paused: boolean) => void;
  scenarios: readonly BundleScenario[];
  scenarioReplay?: ScenarioReplay | undefined;
  schemaVersion: Bundle["schemaVersion"];
  requestedItem?: { id: string } | undefined;
  navigate: (use: TagUse) => void;
}) {
  const [visibilityOverrides, setVisibilityOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const preview = useMemo((): ViewPreview => ({ mode: previewMode, visibility: visibilityOverrides }), [previewMode, visibilityOverrides]);
  const session = useMemo(() => {
    const renderScreen = model?.screens.find(({ sourcePath }) => sourcePath === screen.sourcePath);
    return sceneSession(renderScreen, model, entries, screenRootIds, resolveProperties, live);
  }, [screen.sourcePath, model, entries, screenRootIds, resolveProperties, live]);
  const { scene, language: bundleLanguage, lastUpdateMs, scriptScenes } =
    useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  useLayoutEffect(() => session.setPreview(preview), [session, preview]);
  useLayoutEffect(() => {
    if (!scriptSession) return;
    const instances: ScriptScreenInstance[] = [...scriptScenes.byKey.values()].map(({ key, screen, rootItemId }) => ({
      key, sourcePath: screen.sourcePath, rootItemId,
      snapshotItems: (itemId) => session.snapshotItems(key, screen.sourcePath, itemId),
      applyItemWrites: (writes) => session.applyItemWrites(key, writes),
      recordScriptResult: (target, result, completedAt) => session.recordScriptResult(key, target, result, completedAt),
    }));
    if (!instances.length) instances.push({ key: rootScriptInstance, sourcePath: screen.sourcePath, rootItemId: screen.root.id });
    scriptSession.setInstances(instances);
  }, [scriptSession, scriptScenes, screen.root.id, screen.sourcePath, session]);
  const flashing = (scene?.dependencies?.byFlash.size ?? 0) > 0;
  const { phases, reducedMotion } = useFlashClock(flashing, paused);
  useEffect(() => session.setPhases(phases), [session, phases]);
  const { root, visibility } = useMemo(() => documentTree(screen.root, scene, preview), [screen.root, scene, preview]);
  const indexed = useMemo(() => indexNodes(root), [root]);
  const sourceNodes = useMemo(() => indexNodes(screen.root), [screen.root]);
  const treeById = useMemo(() => new Map(indexed.map((entry) => [entry.node.id, entry])), [indexed]);
  const [selectedId, setSelectedId] = useState(requestedItem?.id ?? screen.root.id);
  const [expanded, setExpanded] = useState(() => new Set([
    ...indexed.filter(({ node }) => node.kind === "screen" || node.kind === "layer").map(({ node }) => node.id),
    ...treeById.get(requestedItem?.id ?? screen.root.id)?.ancestors ?? [],
  ]));
  const [showHidden, setShowHidden] = useState(false);
  const [sidebar, setSidebar] = useState<"objects" | "tags">("objects");
  const [selectedTag, setSelectedTag] = useState<TagRef>();
  const [usage, setUsage] = useState<{ tag: TagRef; uses: readonly TagUse[] }>();
  const outlineHidden = previewMode === "at-rest" && showHidden;
  const [wireframe, setWireframe] = useState(false);
  const [highlightFallbacks, setHighlightFallbacks] = useState(false);
  const [stretchEmbeds, setStretchEmbeds] = useState(false);
  const [language, setLanguage] = useState<string>();
  const [imageIssues, setImageIssues] = useState<readonly ViewIssue[]>([]);
  const [reveal, setReveal] = useState<{ id: string } | null>(requestedItem ?? null);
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
  const selectedView = scene?.byId.get(selected.id);
  const selectedSource = selectedView?.item.sourcePath ?? screen.sourcePath;
  const sourceScripts = scriptCatalog?.screens.get(selectedSource) ?? scriptCatalog?.faceplates.get(selectedSource);
  const sourceItemId = selectedView?.item.id ?? selected.id;
  const definitionPath = selectedView?.item.faceplate?.definitionPath ?? selected.faceplate?.path;
  const faceplateScripts = definitionPath ? scriptCatalog?.faceplates.get(definitionPath) : undefined;
  const selectedEvents = [
    ...(sourceScripts?.events.filter((handler) => handler.itemId === sourceItemId) ?? []),
    ...(faceplateScripts?.events.filter((handler) => handler.itemId === faceplateScripts.rootItemId) ?? []),
  ];
  const scriptBadges = useMemo(() => {
    const badges = new Map<string, ScriptProblemRow>();
    for (const problem of scriptProblems) {
      const { target } = problem;
      if (!target || (!problem.stopped && problem.code !== "script-will-stop")) continue;
      if (problem.stopped && (!target.instanceKey || !stoppedProblemIds.has(problem.id))) continue;
      const key = JSON.stringify([target.sourcePath, target.itemId, problem.stopped ? target.instanceKey : null]);
      if (problem.stopped || !badges.has(key)) badges.set(key, problem);
    }
    return badges;
  }, [scriptProblems, stoppedProblemIds]);
  const badge = useCallback((path: string, itemId: string, name: string, options: {
    canvas: boolean; instanceKey?: string | undefined; definitionPath?: string | undefined;
  }) => {
    const { canvas, instanceKey, definitionPath } = options;
    const problem = (instanceKey && scriptBadges.get(JSON.stringify([path, itemId, instanceKey])))
      || scriptBadges.get(JSON.stringify([path, itemId, null])) || (definitionPath
        ? scriptBadges.get(JSON.stringify([definitionPath, definitionPath, null])) : undefined);
    if (!problem) return null;
    const label = problem.stopped ? text.scripts.stopped : text.scripts.willStop;
    return <button type="button" data-script-badge={problem.stopped ? "stopped" : "warning"}
      className={`screen-inspector__script-badge${canvas ? " screen-inspector__script-badge--canvas" : ""}`}
      aria-label={text.scripts.openProblem(name, label)} title={label} onClick={(event) => {
        event.stopPropagation();
        setProblemRequest({ id: problem.id });
      }}>
      <span aria-hidden="true">!</span>
    </button>;
  }, [scriptBadges]);
  const renderCanvasBadge = useCallback(({ id, item }: ViewNode) =>
    badge(item.sourcePath, item.id, item.name, {
      canvas: true, definitionPath: item.faceplate?.definitionPath,
      instanceKey: scriptScenes.byNode.get(id)?.key,
    }), [badge, scriptScenes]);
  const counts = useMemo(() => {
    const items = sourceNodes.filter(({ node }) => node.kind === "item");
    const groups = sourceNodes.filter(({ node }) => node.kind === "group");
    const references = items.filter(({ node }) => node.faceplateType !== null);
    const hasResolution = references.some(({ node }) => node.faceplate !== undefined);
    const resolved = references.filter(({ node }) =>
      node.faceplate?.status === "resolved" && node.faceplate.path !== null && faceplates.has(node.faceplate.path),
    );
    const drawn = references.filter(({ node }) => {
      const render = scene?.byId.get(node.id);
      return render?.visible && render.embed;
    }).length;
    return { items: items.length, groups: groups.length, references: references.length, hasResolution,
      resolved: resolved.length, drawn };
  }, [sourceNodes, faceplates, scene]);

  useEffect(() => {
    if (!reveal || !tree.current) return;
    const row = rows.current.get(reveal.id);
    if (!row) return;
    if (reveal === requestedItem) row.focus();
    const frame = tree.current.getBoundingClientRect();
    const button = row.getBoundingClientRect();
    if (button.top < frame.top) tree.current.scrollTop += button.top - frame.top;
    if (button.bottom > frame.bottom) tree.current.scrollTop += button.bottom - frame.bottom;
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
  useLayoutEffect(() => { selectionTree.current = { treeById, rootId: root.id }; }, [treeById, root.id]);
  const selectRenderItem = useCallback((id: string) => {
    const { treeById: nodes, rootId } = selectionTree.current;
    const entry = nodes.get(id) ?? nodes.get(rootId);
    if (!entry) return;
    setSelectedId(entry.node.id);
    setExpanded((previous) => new Set([...previous, ...entry.ancestors]));
    setReveal({ id: entry.node.id });
  }, []);

  const writeTag = useCallback((ref: TagRef, value: string): WriteResult & { changed?: boolean } => {
    if (!live) return { ok: false, error: "No tag simulator is open." };
    const previous = live.store.read(ref)?.value;
    const result = live.store.write(ref, value, "io-field");
    return result.ok ? { ...result, changed: !Object.is(previous, live.store.read(ref)?.value) } : result;
  }, [live]);
  function dispatchScriptEvent(id: string, event: ScriptSceneEvent): void {
    if (scriptPausing || !scriptSession) return;
    const item = scene?.byId.get(id)?.item;
    const placement = scriptScenes.byNode.get(id);
    if (!item || !placement) return;
    if (event.name === "InputFinished") {
      const state = live?.store.read(event.ref);
      if (state) scriptSession.invokeEvent(placement.key, item.id, event.name, [state.value]);
    } else scriptSession.invokeEvent(placement.key, item.id, event.name, event.args);
  }
  function focusableScriptItem({ id, item }: ViewNode): boolean {
    const owner = scriptScenes.byNode.get(id);
    return owner !== undefined && scriptCatalog?.screens.get(owner.screen.sourcePath)?.events.some((event) =>
      event.itemId === item.id && (event.event === "KeyDown" || event.event === "KeyUp")) === true;
  }
  function navigateToProblem(target: ScriptProblemTarget): void {
    const placement = target.instanceKey && scriptScenes.byKey.get(target.instanceKey);
    if (placement && placement.screen.sourcePath === target.sourcePath) {
      const id = target.itemId === placement.rootItemId ? placement.containerId ?? root.id
        : placement.items.find(({ item }) => item.id === target.itemId)?.id;
      if (id !== undefined) {
        selectRenderItem(id);
        return;
      }
    }
    navigateToScript(target);
  }
  const scope = live?.store.screenScope(screen.sourcePath) ?? "";

  const reportImageIssues = useCallback((issues: readonly ViewIssue[]) => {
    setImageIssues((previous) => previous.length === issues.length && issues.every((issue, index) => {
      const prior = previous[index];
      return prior?.selectionId === issue.selectionId && prior.code === issue.code
        && prior.property === issue.property && prior.detail === issue.detail;
    }) ? previous : issues);
  }, []);
  const currentImageIssues = imageIssues.filter(({ selectionId, detail, property }) => {
    const node = scene?.byId.get(selectionId);
    return node?.visible && (property === "AlternateGraphic" ? node.item.alternateImage : node.item.image)?.name === detail;
  });

  const activeLanguage = bundleLanguage ?? language ?? scene?.screen.languages[0] ?? "";
  const wireframeView = (overlay: boolean) => (
    <Wireframe screen={screen} nodes={indexed} visibility={visibility} selected={selected} showHidden={outlineHidden}
      overlay={overlay} onSelect={({ node }) => selectRenderItem(node.id)} />
  );

  return (
    <>
      <div className="screen-inspector__view-controls">
        <p className="muted">
          {text.counts(counts.items, counts.groups, counts.references)}
          {scene && counts.references > 0 ? <> · {text.render.faceplatesDrawn(counts.drawn, counts.references)}</>
            : counts.hasResolution && <> · {text.resolved(counts.resolved)}</>}
        </p>
        <label>
          {text.preview}
          <select aria-label={text.preview} value={previewMode} disabled={scriptRunning}
            onChange={(event) => setPreviewMode(event.currentTarget.value === "at-rest" ? "at-rest" : "editor")}>
            <option value="editor">{text.editor}</option>
            <option value="at-rest">{text.atRest}</option>
          </select>
        </label>
        {visibilityOverrides.size > 0 && (
          <button type="button" onClick={() => setVisibilityOverrides(new Map())}>{text.resetVisibility}</button>
        )}
        {previewMode === "at-rest" && (
          <label>
            <input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.currentTarget.checked)} />
            {text.showHidden}
          </label>
        )}
        {scene && (
          <>
            {flashing && (
              reducedMotion ? <span className="muted">Flashing paused by reduced motion</span>
                : <button type="button" aria-pressed={paused} onClick={() => setPaused(!paused)}>Pause flashing</button>
            )}
            {scene.screen.languages.length > 0 && (
              <label>
                {text.render.language}
                <select aria-label={text.render.language} value={activeLanguage}
                  onChange={(event) => {
                    if (live) live.store.setLanguage(event.currentTarget.value);
                    else setLanguage(event.currentTarget.value);
                  }}>
                  {scene.screen.languages.map((culture) => <option key={culture}>{culture}</option>)}
                </select>
              </label>
            )}
            <label>
              <input type="checkbox" checked={wireframe}
                onChange={(event) => setWireframe(event.currentTarget.checked)} />
              {text.render.showWireframe}
            </label>
            <label>
              <input type="checkbox" checked={highlightFallbacks}
                onChange={(event) => setHighlightFallbacks(event.currentTarget.checked)} />
              {text.render.highlightFallbacks}
            </label>
            <label>
              <input type="checkbox" checked={stretchEmbeds}
                onChange={(event) => setStretchEmbeds(event.currentTarget.checked)} />
              {text.render.stretchEmbeds}
            </label>
          </>
        )}
      </div>
      {live && <SimulatorControls key={scope} store={live.store} scope={scope} scenarios={scenarios}
        scenarioReplay={scenarioReplay} schemaVersion={schemaVersion} lastUpdateMs={lastUpdateMs}
        onResetScripts={scriptSession && (() => {
          session.clearScriptValues();
          scriptSession.resetFromStore();
        })} />}
      <div className="screen-inspector__layout">
        <section className="screen-inspector__panel" aria-label={text.objectTree}>
          {live ? <div className="screen-inspector__property-choices" role="group" aria-label="Screen sidebar">
            <button type="button" aria-pressed={sidebar === "objects"} onClick={() => setSidebar("objects")}>
              {text.objects}
            </button>
            <button type="button" aria-pressed={sidebar === "tags"} onClick={() => setSidebar("tags")}>Tags</button>
          </div> : <h3>{text.objects}</h3>}
          {sidebar === "tags" && live ? (
            <>
              <TagsPanel store={live.store} tables={tagTables} scope={scope} selectedTag={selectedTag} onWhereUsed={model ? (tag) =>
                setUsage({ tag, uses: findTagUses(model, entries, live, tag) }) : undefined} />
              {usage && <TagUses {...usage} onClose={() => setUsage(undefined)}
                onSelect={(use) => {
                  if (use.screenPath === screen.sourcePath) {
                    setSidebar("objects");
                    selectRenderItem(use.id);
                  } else {
                    navigate(use);
                  }
                }} />}
            </>
          ) : <div className="screen-inspector__tree" ref={tree}>
            <ul>
              <ObjectBranch
                node={root}
                selected={selected.id}
                expanded={expanded}
                visibility={visibility}
                onSelect={(node) => setSelectedId(node.id)}
                onToggle={toggle}
                onVisibility={setObjectVisibility}
                {...(scriptBadges.size > 0 && { renderBadge: (node: ScreenNode) => {
                  const item = scene?.byId.get(node.id)?.item;
                  const path = item?.sourcePath ?? screen.sourcePath;
                  const itemId = item?.id ?? node.id;
                  return badge(path, itemId, node.name, {
                    canvas: false, definitionPath: item?.faceplate?.definitionPath ?? node.faceplate?.path ?? undefined,
                    instanceKey: scriptScenes.byNode.get(node.id)?.key ??
                      (node.id === root.id ? rootScriptInstance : undefined),
                  });
                } })}
                onRow={(id, row) => {
                  if (row) rows.current.set(id, row);
                  else rows.current.delete(id);
                }}
              />
            </ul>
          </div>}
        </section>
        <section className="screen-inspector__panel" aria-label={scene ? text.render.heading : text.screenWireframe}>
          <h3>{scene ? text.render.heading : text.wireframe}</h3>
          {scene ? (
            <RenderViewport width={scene.screen.width} height={scene.screen.height}
              overlay={wireframe ? wireframeView(true) : null}>
              <ScreenScene scene={scene} language={activeLanguage} selection={selected.id}
                selectItem={selectRenderItem} highlightFallbacks={highlightFallbacks}
                stretchEmbeds={stretchEmbeds} showHidden={outlineHidden} onImageIssues={reportImageIssues}
                onWriteTag={live && writeTag}
                renderScriptBadge={scriptBadges.size > 0 ? renderCanvasBadge : undefined}
                isScriptFocusTarget={scriptRunning ? focusableScriptItem : undefined}
                onScriptEvent={scriptRunning ? dispatchScriptEvent : undefined} />
            </RenderViewport>
          ) : <div className="screen-inspector__stage">{wireframeView(false)}</div>}
        </section>
        <section className="screen-inspector__panel" aria-label={text.objectProperties}>
          <h3>{text.properties}</h3>
          <Properties node={selected} faceplates={faceplates} view={selectedView}
            screen={selected.id === root.id ? scene?.screen : undefined}
            events={selectedEvents}
            scriptRuns={scene?.scriptResults?.get(selected.id)?.values}
            onSelectTag={live ? (ref) => {
              setSelectedTag(live.store.resolve(ref));
              setUsage(undefined);
              setSidebar("tags");
            } : undefined} />
        </section>
      </div>
      {scene && (
        <RenderProblems scene={scene} imageIssues={currentImageIssues} selectItem={selectRenderItem}
          sourceIssues={sourceIssues} scriptProblems={scriptProblems} {...(problemRequest && { problemRequest })}
          navigateScriptProblem={(problem) => { if (problem.target) navigateToProblem(problem.target); }} />
      )}
      {scriptTrace && <ScriptTracePanel entries={scriptTrace} />}
      {live && <SimulatorWriteLog store={live.store} />}
      {screen.diagnostics.length > 0 && (
        <details className="screen-inspector__diagnostics">
          <summary>{text.wireframeDiagnostics(screen.diagnostics.length)}</summary>
          <ul>
            {screen.diagnostics.map((message, index) => <li key={index}>{message}</li>)}
          </ul>
        </details>
      )}
    </>
  );
}

function saveModel(screen: RenderScreen) {
  const json = JSON.stringify(screen,
    (_key: string, value: unknown) => typeof value === "bigint" ? value.toString() : value, 2);
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${screen.name.replace(/[^\p{L}\p{N}_.-]+/gu, "-")}-render-model.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function ScreenInspector({ screens, faceplates = noFaceplates, model, entries = noEntries,
  sourceIssues = noSourceIssues, scriptCatalog, desktopProduced = false, resolveProperties, live,
  tagTables = noTagTables, scenarios = noScenarios,
  scenarioReplay, schemaVersion = "0.1" }: {
  screens: readonly ScreenView[];
  faceplates?: ReadonlyMap<string, BundleFaceplate>;
  model?: RenderModel;
  entries?: ReadonlyMap<string, BundleEntry>;
  sourceIssues?: readonly { path: string; message: string }[];
  scriptCatalog?: ScriptCatalog;
  desktopProduced?: boolean;
  resolveProperties?: ResolveRenderProperties;
  live?: LiveResolver;
  tagTables?: readonly BundleTagTable[];
  scenarios?: readonly BundleScenario[];
  scenarioReplay?: ScenarioReplay | undefined;
  schemaVersion?: Bundle["schemaVersion"];
}) {
  const headingId = useId();
  const [activePath, setActivePath] = useState(screens[0]?.sourcePath);
  const [requestedItem, setRequestedItem] = useState<{ id: string }>();
  const [previewMode, setPreviewMode] = useState<ViewPreviewMode>("editor");
  const [paused, setPaused] = useState(false);
  const active = screens.find((screen) => screen.sourcePath === activePath) ?? screens[0];
  const screenRootIds = useMemo(() => new Map(screens.map(({ sourcePath, root }) => [sourcePath, root.id])), [screens]);
  const scriptSession = useMemo(() => live && scriptCatalog?.modules.size ? new ScriptSession({
    catalog: scriptCatalog, store: live.store, tables: tagTables, desktopProduced,
  }) : undefined, [live, scriptCatalog, tagTables, desktopProduced]);
  useEffect(() => {
    scriptSession?.connect();
    return () => scriptSession?.disconnect();
  }, [scriptSession]);
  const scriptState = useSyncExternalStore<ReturnType<ScriptSession["getSnapshot"]> | undefined>(
    scriptSession?.subscribe ?? absentScriptSubscription,
    scriptSession?.getSnapshot ?? absentScriptState,
    scriptSession?.getSnapshot ?? absentScriptState,
  );
  const scriptRunning = scriptState?.mode === "run";
  const staticProblems = useMemo((): ScriptProblemRow[] => {
    if (!scriptCatalog) return [];
    const sourceProblems: ScriptProblemRow[] = scriptCatalog.diagnostics.map(({ code, path, message }, index) => ({
      id: `script-source-${index}`, code, severity: code === "orphan-script-module" ? "info" : "error",
      message: `${path} · ${message}`, count: 1, stopped: false,
    }));
    const gaps = scriptCatalog.apiInventory.scripts.flatMap((script, index) => {
      if (!script.willStop) return [];
      const members = script.uses.filter(({ classification }) => classification === "gap" || classification === "unknown");
      return script.targets.map((target, targetIndex): ScriptProblemRow => ({
        id: `script-static-${index}-${targetIndex}`, code: "script-will-stop", severity: "warning", count: 1, stopped: false,
        message: text.scripts.unsupportedApis(members.map(({ api }) => api)), target,
        ...(script.functionName !== null && { script: script.functionName }),
      }));
    });
    return [...sourceProblems, ...gaps];
  }, [scriptCatalog]);
  const scriptProblems = useMemo(() => [...staticProblems, ...scriptState?.problems ?? []], [staticProblems, scriptState?.problems]);
  if (!active) return null;
  const renderScreen = model?.screens.find(({ sourcePath }) => sourcePath === active.sourcePath);
  const names = new Set<string>();
  const ambiguousNames = new Set<string>();
  for (const { name } of screens) {
    if (names.has(name)) ambiguousNames.add(name);
    else names.add(name);
  }
  function navigateToItem(screenPath: string, id: string) {
    setActivePath(screenPath);
    setRequestedItem({ id });
  }
  function navigateToScript(target: ScriptApiTarget) {
    if (target.kind === "screen") {
      navigateToItem(target.sourcePath, target.itemId);
      return;
    }
    if (!model) return;
    const renderScreens = renderScreen ? [renderScreen, ...model.screens.filter((entry) => entry !== renderScreen)] : model.screens;
    for (const screen of renderScreens) {
      const scene = buildViewScene(screen, model, entries, resolveProperties, { mode: previewMode, visibility: new Map() });
      const match = [...scene.byId.values()].find((node) =>
        (node.item.sourcePath === target.sourcePath && node.item.id === target.itemId) ||
        (target.itemId === target.sourcePath && node.embed?.screen.sourcePath === target.sourcePath));
      if (match) {
        navigateToItem(screen.sourcePath, match.id);
        return;
      }
    }
  }

  return (
    <section className="screen-inspector" aria-labelledby={headingId}>
      <div className="screen-inspector__heading">
        <h2 id={headingId}>{text.heading}</h2>
        {screens.length === 1 ? <p>{active.name}</p> : (
          <label>
            {text.screen}
            <select aria-label={text.screen} value={active.sourcePath} onChange={(event) => {
              setActivePath(event.currentTarget.value);
              setRequestedItem(undefined);
            }}>
              {screens.map((screen) => (
                <option value={screen.sourcePath} key={screen.sourcePath}>
                  {ambiguousNames.has(screen.name) ? screen.sourcePath : screen.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {renderScreen && (
          <button type="button" onClick={() => saveModel(renderScreen)}>{text.render.saveModel}</button>
        )}
      </div>
      {scriptSession && scriptState && <ScriptRunControls session={scriptSession} state={scriptState} />}
      <ScreenDocument screen={active} screenRootIds={screenRootIds} faceplates={faceplates} model={model}
        entries={entries} sourceIssues={sourceIssues} scriptCatalog={scriptCatalog}
        scriptSession={scriptSession} scriptRunning={scriptRunning} scriptPausing={scriptState?.pausing === true}
        scriptProblems={scriptProblems} stoppedProblemIds={scriptState?.stoppedProblemIds ?? noStoppedScriptProblems}
        scriptTrace={scriptState?.trace} navigateToScript={navigateToScript}
        resolveProperties={resolveProperties} live={live} tagTables={tagTables}
        previewMode={scriptRunning ? "at-rest" : previewMode}
        scenarios={scenarios} scenarioReplay={scenarioReplay} schemaVersion={schemaVersion}
        requestedItem={requestedItem} navigate={(use) => navigateToItem(use.screenPath, use.id)}
        setPreviewMode={setPreviewMode} paused={paused} setPaused={setPaused} key={active.sourcePath} />
      {scriptCatalog?.apiInventory && scriptCatalog.modules.size > 0 && (
        <ScriptInventoryPanel inventory={scriptCatalog.apiInventory} onSelect={navigateToScript} />
      )}
    </section>
  );
}
