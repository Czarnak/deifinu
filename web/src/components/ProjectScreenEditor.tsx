import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { OpenedBundle } from "../bundle";
import { getItemDescription } from "../editor/catalogue";
import { readItemPoints } from "../editor/itemGeometryEdits";
import type { DuplicateSeriesOperation, SeriesPreviewRow } from "../editor/itemSeries";
import { externalProjectItemId } from "../editor/projectExternalChanges";
import { projectFaceplateChoices } from "../editor/projectFaceplates";
import {
  projectScreenRoots, projectSourcePrefix, screenFontSuffix, screenSuffix, screenTextSuffix,
} from "../editor/projectScreenLifecycle";
import type { ProjectScreenCommand } from "../editor/projectScreens";
import type { ScreenEditOperation } from "../editor/screenEdits";
import { authoredSize } from "../editor/workspaceGeometry";
import { screenFindings, type WorkspaceFinding } from "../editor/workspaceFindings";
import { BoundaryDetail, BoundaryMarker } from "./BoundaryDetail";
import type { ScreenView } from "../generated/types";
import type { RenderPoint } from "../render/normalize";
import { parseColor } from "../render/normalize/values";
import type { ResourceJump } from "../scriptEditing/resourceNavigation";
import {
  CloseIcon, CopyIcon, EditIcon, ItemTypeIcon, LayersIcon, PlusIcon, SearchIcon, SettingsIcon, ShapesIcon, TrashIcon,
} from "./Icons";
import { ProjectObjectCanvas, type EditorItemTarget } from "./ProjectObjectCanvas";
import { ProjectArrangeTools } from "./ProjectArrangeTools";
import { ProjectBindingEditor } from "./ProjectBindingEditor";
import { ProjectFaceplateEditor } from "./ProjectFaceplateEditor";
import { ProjectItemPoints } from "./ProjectItemPoints";
import { ProjectPropertyEditor, ScreenWindowTarget } from "./ProjectPropertyEditor";
import { ProjectScriptEditor } from "./ProjectScriptEditor";
import { ProjectSeriesEditor } from "./ProjectSeriesEditor";
import { ProjectTextFontEditor } from "./ProjectTextFontEditor";
import {
  canArrangeObject, constrainPlacement, createPlacement, placeObject, projectObjects, ProjectObjectSettings, ProjectObjectTools,
  QUICK_INSERT_TYPES, resolveDroppedPlacement, setComponentDragData,
  type DroppedComponent, type EditorObject, type Placement, type RegistryFaceplateOption,
} from "./ProjectObjectTools";
import { canvasAlignmentOperations, projectCanvasScene, type CanvasAlignment } from "./projectCanvasGeometry";

interface ScreenSelection {
  viewPath: string;
  screen: ScreenView;
}

interface ScreenEditorProps {
  bundle: OpenedBundle;
  draftViews: ReadonlySet<string>;
  selected: string | null;
  resourceJump?: ResourceJump | undefined;
  disabled: boolean;
  external?: readonly string[] | undefined;
  registryFaceplates?: readonly RegistryFaceplateOption[];
  registryName?: string | null | undefined;
  onPickRegistry?: (() => void) | undefined;
  onSelect: (path: string) => void;
  onScreenCommand: (command: ProjectScreenCommand, onDone?: () => void) => void;
  onEdit: (target: ScreenSelection, operations: readonly ScreenEditOperation[], onDone?: () => void) => void;
  onPlaceRegistryFaceplate?: ((
    target: ScreenSelection,
    option: RegistryFaceplateOption,
    name: string,
    layer: string,
    point: RenderPoint,
    exact: boolean,
    onDone?: () => void,
  ) => void) | undefined;
  onSetFaceplateType?: ((
    target: ScreenSelection,
    object: EditorObject,
    token: string,
    registryOption?: RegistryFaceplateOption,
  ) => void) | undefined;
  onPreviewSeries: (target: ScreenSelection, operation: DuplicateSeriesOperation) => Promise<readonly SeriesPreviewRow[]>;
}

type ScreenForm = "create" | "copy" | "rename";
type LeftTab = "components" | "layers";
type InspectorTab = "design" | "data" | "events" | "series";

const INSPECTOR_TABS: readonly { id: InspectorTab; label: string }[] = [
  { id: "design", label: "Design" },
  { id: "data", label: "Data" },
  { id: "events", label: "Events" },
  { id: "series", label: "Series" },
];

type ClipboardOperation = Extract<ScreenEditOperation, { op: "pasteItems" }>;

interface ScreenClipboard {
  device: string;
  data: ClipboardOperation["clipboard"];
}

const ambiguousName = "Ambiguous target. More than one object has this name in the same layer.";

function itemKey({ layer, item }: EditorItemTarget): string {
  return JSON.stringify([layer, item]);
}

function sameItem(left: EditorItemTarget, right: EditorItemTarget): boolean {
  return left.item === right.item && left.layer === right.layer;
}

function clipboardDevice(screen: ScreenView): string {
  return projectScreenRoots([screen.sourcePath])[0]?.toLowerCase() ?? "";
}

async function copyScreenItems(bundle: OpenedBundle, screen: ScreenView, items: readonly EditorItemTarget[]): Promise<ScreenClipboard> {
  const stem = projectSourcePrefix + screen.sourcePath.slice(0, -screenSuffix.length);
  const source = bundle.entries.get(projectSourcePrefix + screen.sourcePath);
  if (!source) throw new Error("The project is missing the selected screen's VCI source.");
  const [document, textLibrary, fontLibrary] = await Promise.all([
    source.read(),
    bundle.entries.get(stem + screenTextSuffix)?.read(),
    bundle.entries.get(stem + screenFontSuffix)?.read(),
  ]);
  return {
    device: clipboardDevice(screen),
    data: {
      screen: screen.name, source: document, items,
      ...(textLibrary !== undefined && { textLibrary }),
      ...(fontLibrary !== undefined && { fontLibrary }),
    },
  };
}

function readName(form: HTMLFormElement): string {
  const value = new FormData(form).get("screenName");
  return typeof value === "string" ? value.trim() : "";
}

function ScreenSettings({ screen, disabled, onEdit }: {
  screen: ScreenView;
  disabled: boolean;
  onEdit: (operation: ScreenEditOperation) => void;
}) {
  const background = parseColor(screen.root.properties.BackColor)?.slice(0, 7) ?? "#ffffff";

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const width = Number(form.get("width"));
    const height = Number(form.get("height"));
    const color = form.get("background");
    const dimensions = {
      ...(width !== screen.width && { width }),
      ...(height !== screen.height && { height }),
    };
    const fill = typeof color === "string" && color !== background ? color : undefined;
    if (width === screen.width && height === screen.height && fill === undefined) return;
    onEdit({ op: "setScreenProperties", ...dimensions, ...(fill !== undefined && { background: fill }) });
  }

  return (
    <form className="project-editor__fields" onSubmit={submit}>
      <div className="project-editor__fields-2col">
        <label>Width <input type="number" name="width" min={1} max={2_147_483_647} step={1} required defaultValue={screen.width} disabled={disabled} /></label>
        <label>Height <input type="number" name="height" min={1} max={2_147_483_647} step={1} required defaultValue={screen.height} disabled={disabled} /></label>
      </div>
      <label className="project-editor__color-row">
        <span>Background</span>
        <span className="project-editor__color-field">
          <input type="color" name="background" defaultValue={background} disabled={disabled} />
          <code>{background}</code>
        </span>
      </label>
      <button type="submit" disabled={disabled}>Apply screen settings</button>
    </form>
  );
}

function moveTabFocus(event: KeyboardEvent<HTMLElement>, ids: readonly string[], current: string, onPick: (id: string) => void): void {
  const index = ids.indexOf(current);
  if (index < 0) return;
  let next = -1;
  if (event.key === "ArrowRight") next = (index + 1) % ids.length;
  else if (event.key === "ArrowLeft") next = (index - 1 + ids.length) % ids.length;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = ids.length - 1;
  if (next < 0) return;
  event.preventDefault();
  const id = ids[next]!;
  onPick(id);
  const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  buttons[next]?.focus();
}

function FaceplateTypeForm({ bundle, object, registryFaceplates, disabled, onSelectType }: {
  bundle: OpenedBundle;
  object: EditorObject;
  registryFaceplates: readonly RegistryFaceplateOption[];
  disabled: boolean;
  onSelectType: (token: string, registryOption?: RegistryFaceplateOption) => void;
}) {
  const captured = projectFaceplateChoices(bundle);
  const embeddedTokens = new Set(captured.map(({ token }) => token));
  const external = registryFaceplates.filter(({ containedType }) => !embeddedTokens.has(containedType));
  const current = object.node.faceplateType ?? "";
  const [choice, setChoice] = useState(current);
  const changed = choice !== "" && choice !== current;

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (!changed || disabled) return;
    const registryOption = external.find(({ containedType }) => containedType === choice);
    onSelectType(choice, registryOption);
  }

  return (
    <form className="project-editor__fields" aria-label="Faceplate type" onSubmit={submit}>
      <label>
        Contained faceplate
        <select value={choice} disabled={disabled || (!captured.length && !external.length)}
          onChange={(event) => setChoice(event.currentTarget.value)}>
          <option value="" disabled>{current || "Choose faceplate"}</option>
          {captured.length > 0 && (
            <optgroup label="Captured in project">
              {captured.map(({ token, label }) => <option key={token} value={token}>{label}</option>)}
            </optgroup>
          )}
          {external.length > 0 && (
            <optgroup label="From registry">
              {external.map(({ containedType, label }) => (
                <option key={containedType} value={containedType}>{label}</option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      <button type="submit" className="btn-secondary" disabled={disabled || !changed}>Apply faceplate</button>
    </form>
  );
}

export function ProjectScreenEditor({
  bundle, draftViews, selected, resourceJump, disabled, external,
  registryFaceplates = [], registryName, onPickRegistry,
  onSelect, onScreenCommand, onEdit, onPlaceRegistryFaceplate, onSetFaceplateType, onPreviewSeries,
}: ScreenEditorProps) {
  const [form, setForm] = useState<ScreenForm | null>(null);
  const [renamingObject, setRenamingObject] = useState(false);
  const [leftTab, setLeftTab] = useState<LeftTab>("components");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("design");
  const [objectQuery, setObjectQuery] = useState("");
  const [boundaryFilter, setBoundaryFilter] = useState<WorkspaceFinding["state"] | "all">("all");
  const [showBoundaries, setShowBoundaries] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const toolboxSearch = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const copyRequest = useRef(0);
  const [selection, setSelection] = useState<{ viewPath: string; items: readonly EditorItemTarget[] } | null>(null);
  const [placement, setPlacement] = useState<{ viewPath: string; tool: Placement } | null>(null);
  const [clipboard, setClipboard] = useState<ScreenClipboard | null>(null);
  const [arrangeError, setArrangeError] = useState("");
  const [pointMode, setPointMode] = useState<{ viewPath: string; item: EditorItemTarget } | null>(null);
  const [grid, setGrid] = useState(10);
  const [snap, setSnap] = useState(true);
  const [lastJump, setLastJump] = useState<ResourceJump>();
  const destination = useRef<HTMLButtonElement>(null);
  const reveal = useRef<(items: readonly EditorItemTarget[]) => boolean>(null);
  // Apply the jump once. A later selection or edit stays under the user's control.
  if (resourceJump !== lastJump) {
    setLastJump(resourceJump);
    if (resourceJump?.panel === "edit" && resourceJump.viewPath === selected) {
      setLeftTab("layers");
      setInspectorTab("design");
      setForm(null);
      setPlacement(null);
      setPointMode(null);
      setObjectQuery("");
      setBoundaryFilter("all");
      setSelection(resourceJump.object ? { viewPath: resourceJump.viewPath, items: [resourceJump.object] } : null);
    }
  }
  useEffect(() => {
    if (resourceJump?.panel !== "edit" || resourceJump.viewPath !== selected) return;
    destination.current?.focus();
    const item = resourceJump.object;
    if (!item || typeof requestAnimationFrame === "undefined") return;
    const frame = requestAnimationFrame(() => showObjects([item]));
    return () => cancelAnimationFrame(frame);
  }, [resourceJump, selected]);
  const { screens, target, scene } = useMemo(() => {
    const screens = bundle.screens.flatMap((screen, index): ScreenSelection[] => {
      const viewPath = bundle.manifest.contents.screens[index];
      return viewPath ? [{ screen, viewPath }] : [];
    });
    const target = screens.find(({ viewPath }) => viewPath === selected) ?? screens[0];
    return { screens, target, scene: target ? projectCanvasScene(bundle, target.screen.sourcePath) : undefined };
  }, [bundle, selected]);
  const screenRoots = projectScreenRoots(screens.map(({ screen }) => screen.sourcePath));
  const draft = target ? draftViews.has(target.viewPath) : false;
  const previewSeries = useCallback(async (operation: DuplicateSeriesOperation) => {
    if (!target) throw new Error("Choose a screen before previewing a series.");
    return onPreviewSeries(target, operation);
  }, [target, onPreviewSeries]);
  const objects = useMemo(() => target ? projectObjects(target.screen) : [], [target]);
  const byTarget = useMemo(() => {
    const entries = new Map<string, typeof objects[number] | null>();
    for (const entry of objects) {
      const key = itemKey(entry.target);
      entries.set(key, entries.has(key) ? null : entry);
    }
    return entries;
  }, [objects]);
  const isAmbiguous = (item: EditorItemTarget) => byTarget.get(itemKey(item)) === null;
  const findings = useMemo(() => target ? screenFindings(target.screen) : [], [target]);
  const byNode = useMemo(() => new Map(findings.map((row) => [row.nodeId, row])), [findings]);
  const normalizedObjectQuery = objectQuery.trim().toLowerCase();
  const visibleObjects = objects.filter(({ node, target: item }) =>
    (boundaryFilter === "all" || byNode.get(node.id)?.state === boundaryFilter) &&
    (!normalizedObjectQuery || item.item.toLowerCase().includes(normalizedObjectQuery)
      || node.objectType.toLowerCase().includes(normalizedObjectQuery)
      || item.layer.toLowerCase().includes(normalizedObjectQuery)));
  const updatedObjects = new Set<string>();
  if (target && external?.length) {
    const parents = new Map<string, readonly string[]>();
    const edits = new Set(external);
    for (const { node, target: item, parent } of objects) {
      const path = [...(parents.get(parent) ?? [item.layer]), item.item];
      parents.set(node.id, path);
      if (edits.has(externalProjectItemId(target.screen.sourcePath, path))) updatedObjects.add(node.id);
    }
  }
  const selectedObjects = selection?.viewPath === target?.viewPath
    ? (selection?.items ?? []).flatMap((item) => {
      const object = byTarget.get(itemKey(item));
      return object ? [object] : [];
    }) : [];
  const object = selectedObjects.length === 1 ? selectedObjects[0] : undefined;
  const finding = object && byNode.get(object.node.id);
  const selectedItems = selectedObjects.map(({ target }) => target);
  const tool = placement?.viewPath === target?.viewPath ? placement?.tool : undefined;
  const pointEditing = pointMode && object && pointMode.viewPath === target?.viewPath && sameItem(pointMode.item, object.target);
  const points = object ? readItemPoints(object.node.objectType, object.node.properties) : null;
  const canPaste = Boolean(clipboard && target && clipboard.device === clipboardDevice(target.screen));
  const formHeading = form === "copy" ? "Copy screen" : form === "rename" ? "Rename screen" : "New screen";
  const activeInspectorTab: InspectorTab = !object && inspectorTab !== "design" ? "design" : inspectorTab;
  const defaultLayer = target?.screen.root.children[0]?.name ?? "";
  const [renameScope, setRenameScope] = useState<string>("");
  const currentRenameScope = `${target?.viewPath ?? ""}:${object?.node.id ?? ""}`;
  if (renameScope !== currentRenameScope) {
    setRenameScope(currentRenameScope);
    setRenamingObject(false);
  }

  useEffect(() => {
    if (form) nameInput.current?.focus();
  }, [form]);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = readName(event.currentTarget);
    if (!name) return;
    if (form === "create") {
      const fields = new FormData(event.currentTarget);
      const directory = fields.get("directory");
      onScreenCommand({
        op: "createScreen", name, width: Number(fields.get("width")), height: Number(fields.get("height")),
        ...(typeof directory === "string" && { directory }),
      },
        () => setForm(null));
    } else if (target && form) {
      onScreenCommand({ op: form === "copy" ? "copyScreen" : "renameScreen", screen: target.screen.sourcePath, name },
        () => setForm(null));
    }
  }

  function selectObject(item: EditorItemTarget | null, extend = false): void {
    setArrangeError("");
    if (item && isAmbiguous(item)) {
      setSelection(null);
      setArrangeError(ambiguousName);
      return;
    }
    if (!target || !item) {
      setSelection(null);
      return;
    }
    setSelection((previous) => {
      const existing = extend && previous?.viewPath === target.viewPath ? previous.items : [];
      const items = existing.some((entry) => sameItem(entry, item))
        ? existing.filter((entry) => !sameItem(entry, item))
        : [...existing, item];
      return { viewPath: target.viewPath, items };
    });
  }

  function focusCanvas(): void {
    canvas.current?.querySelector<HTMLElement>("[data-project-canvas]")?.focus({ preventScroll: true });
  }

  function showObjects(items: readonly EditorItemTarget[]): void {
    setArrangeError(reveal.current?.(items) ? "" :
      "Cannot show this selection. Its bounds are unknown or outside the editing workspace.");
  }

  function place(placementTool: Placement, point: RenderPoint, exact = false): void {
    if (!target) return;
    setArrangeError("");
    const onDone = () => {
      setPlacement(null);
      selectObject({ item: placementTool.name, layer: placementTool.layer || "Layer_0" });
      focusCanvas();
    };
    if (placementTool.registryFaceplate && onPlaceRegistryFaceplate) {
      onPlaceRegistryFaceplate(target, placementTool.registryFaceplate, placementTool.name, placementTool.layer, point, exact, onDone);
      return;
    }
    const operations: ScreenEditOperation[] = target.screen.root.children.length ? [] : [{ op: "createLayer", index: 0 }];
    // Let batch validation reject exact requests without substituting a different anchor.
    const position = exact ? point : constrainPlacement(placementTool, point, authoredSize(target.screen));
    if (!position) {
      setArrangeError("The object does not fit in the editing workspace.");
      return;
    }
    operations.push(placeObject(placementTool, position));
    onEdit(target, operations, onDone);
  }

  function dropComponent(payload: DroppedComponent, point: RenderPoint): void {
    if (!target) return;
    const nextTool = resolveDroppedPlacement(payload, bundle, objects, defaultLayer, registryFaceplates);
    if (nextTool) place(nextTool, point);
  }

  function deleteSelected(): void {
    if (!target || !selectedObjects.length || disabled) return;
    const byId = new Map(objects.map((entry) => [entry.node.id, entry]));
    const selectedIds = new Set(selectedObjects.map(({ node }) => node.id));
    const roots = selectedObjects.filter((entry) => {
      let parentId = entry.parent;
      while (parentId) {
        if (selectedIds.has(parentId)) return false;
        parentId = byId.get(parentId)?.parent ?? "";
      }
      return true;
    });
    const operations: ScreenEditOperation[] = roots.map(({ target: item }) => ({ op: "deleteItem", ...item }));
    setArrangeError("");
    onEdit(target, operations, () => {
      setSelection(null);
      setPointMode(null);
      focusCanvas();
    });
  }

  function align(alignment: CanvasAlignment): void {
    if (!target || !scene) return;
    setArrangeError("");
    try {
      const operations = canvasAlignmentOperations(scene, selectedItems, alignment);
      if (operations.length) onEdit(target, operations);
    } catch (error) {
      setArrangeError(error instanceof Error ? error.message : String(error));
    }
  }

  function copy(): void {
    if (!target || !selectedItems.length || !selectedObjects.every(({ node }) => canArrangeObject(node))) return;
    const request = ++copyRequest.current;
    setArrangeError("");
    void copyScreenItems(bundle, target.screen, selectedItems).then((content) => {
      if (copyRequest.current === request) setClipboard(content);
    }).catch((error: unknown) => {
      if (copyRequest.current === request) setArrangeError(error instanceof Error ? error.message : String(error));
    });
  }

  function paste(layer: string): void {
    if (!canPaste || !target || !clipboard) return;
    setArrangeError("");
    onEdit(target, [{ op: "pasteItems", layer, clipboard: clipboard.data }]);
  }

  function openMoreComponents(): void {
    setLeftTab("components");
    window.requestAnimationFrame(() => toolboxSearch.current?.focus());
  }

  return (
    <div className="project-editor" onKeyDown={(event) => {
      if (disabled || event.defaultPrevented ||
          (event.target instanceof Element && event.target.closest(".script-code, [contenteditable=true]")) ||
          event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement ||
          event.target instanceof HTMLSelectElement) return;
      if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key === "Delete" &&
          selectedItems.length && !(event.target instanceof Element && event.target.closest("form"))) {
        event.preventDefault();
        deleteSelected();
        return;
      }
      if (!event.ctrlKey && !event.metaKey) return;
      if (event.key.toLowerCase() === "c" && selectedItems.length) {
        event.preventDefault();
        copy();
      }
      if (event.key.toLowerCase() === "v" && canPaste && target) {
        const layer = selectedItems[0]?.layer ?? target.screen.root.children[0]?.name;
        if (layer) {
          event.preventDefault();
          paste(layer);
        }
      }
    }}>
      {/* Left Sidebar: Screen switcher + Components toolbox / Screens & Objects */}
      <aside className="project-editor__panel project-editor__sidebar" aria-label="Components and layers">
        <div className="project-editor__screen-switcher">
          <div className="project-editor__screen-switcher-row">
            {screens.length > 0 ? (
              <label className="project-editor__screen-select-label">
                <span className="visually-hidden">Active screen</span>
                <select
                  aria-label="Active screen"
                  value={target?.viewPath ?? ""}
                  disabled={disabled}
                  onChange={(event) => {
                    setForm(null);
                    setPlacement(null);
                    onSelect(event.currentTarget.value);
                  }}
                >
                  {screens.map(({ screen, viewPath }) => (
                    <option key={viewPath} value={viewPath}>{screen.name}</option>
                  ))}
                </select>
              </label>
            ) : (
              <span className="muted">No screens yet</span>
            )}
            <button
              type="button"
              className="btn-secondary btn-icon"
              aria-label="New screen"
              title="New screen"
              disabled={disabled}
              onClick={() => setForm("create")}
            >
              <PlusIcon size={15} />
            </button>
          </div>
          {form && (
            <form className="project-editor__screen-form" key={form} onSubmit={submit} aria-label={formHeading}>
              <h4>{formHeading}</h4>
              <label>Screen name <input ref={nameInput} name="screenName" required autoComplete="off"
                defaultValue={form === "rename" ? target?.screen.name : ""} /></label>
              {form === "create" && (
                <>
                  {screenRoots.length > 1 && (
                    <label>HMI device <select name="directory"
                      defaultValue={target ? projectScreenRoots([target.screen.sourcePath])[0] : undefined}>
                      {screenRoots.map((root) => <option key={root} value={root}>{root}</option>)}
                    </select></label>
                  )}
                  <div className="project-editor__fields-2col">
                    <label>Initial width <input name="width" type="number" min={1} max={2_147_483_647} required defaultValue={1024} /></label>
                    <label>Initial height <input name="height" type="number" min={1} max={2_147_483_647} required defaultValue={600} /></label>
                  </div>
                </>
              )}
              <div className="project-editor__heading">
                <button type="submit" disabled={disabled}>{formHeading}</button>
                <button type="button" className="btn-secondary" onClick={() => setForm(null)}>Cancel</button>
              </div>
            </form>
          )}
        </div>

        <div
          className="project-editor__tablist"
          role="tablist"
          aria-label="Left sidebar panels"
          onKeyDown={(event) => moveTabFocus(event, ["components", "layers"], leftTab, (id) => setLeftTab(id as LeftTab))}
        >
          <button
            type="button"
            role="tab"
            id="left-tab-components"
            aria-selected={leftTab === "components"}
            aria-controls="left-panel-components"
            tabIndex={leftTab === "components" ? 0 : -1}
            onClick={() => setLeftTab("components")}
          >
            <ShapesIcon size={14} />
            Components
          </button>
          <button
            type="button"
            role="tab"
            id="left-tab-layers"
            aria-selected={leftTab === "layers"}
            aria-controls="left-panel-layers"
            tabIndex={leftTab === "layers" ? 0 : -1}
            onClick={() => setLeftTab("layers")}
          >
            <LayersIcon size={14} />
            Screens &amp; Objects
          </button>
        </div>

        <div className="project-editor__sidebar-body">
          {leftTab === "components" ? (
            <div role="tabpanel" id="left-panel-components" aria-labelledby="left-tab-components">
              {target ? (
                <ProjectObjectTools
                  key={target.viewPath}
                  bundle={bundle}
                  screen={target.screen}
                  objects={objects}
                  disabled={disabled}
                  placing={Boolean(tool)}
                  armedTool={tool}
                  registryFaceplates={registryFaceplates}
                  registryName={registryName}
                  onPickRegistry={onPickRegistry}
                  searchInputRef={toolboxSearch}
                  onPlace={place}
                  onArm={(nextTool) => {
                    setPlacement({ viewPath: target.viewPath, tool: nextTool });
                    focusCanvas();
                  }}
                  onCancel={() => setPlacement(null)}
                />
              ) : (
                <p className="muted" style={{ padding: "0.75rem" }}>Create a screen to start adding components.</p>
              )}
            </div>
          ) : (
            <div role="tabpanel" id="left-panel-layers" aria-labelledby="left-tab-layers" className="project-editor__layers-panel">
              <div className="project-editor__heading">
                <h3 id="project-screen-list">Screens</h3>
                <span className="muted project-editor__count">{screens.length}</span>
              </div>
              {screens.length > 0 && (
                <ul className="project-editor__screens" aria-labelledby="project-screen-list">
                  {screens.map(({ screen, viewPath }) => (
                    <li key={viewPath}>
                      <button type="button" disabled={disabled} aria-pressed={target?.viewPath === viewPath} title={screen.sourcePath}
                        ref={resourceJump?.panel === "edit" && resourceJump.viewPath === viewPath && !resourceJump.object
                          ? destination : undefined}
                        onClick={() => { setForm(null); setPlacement(null); onSelect(viewPath); }}>
                        <span className="project-editor__item-name">{screen.name}</span>
                        <span className="project-editor__item-meta">{screen.width}×{screen.height}</span>
                        {external?.includes(projectSourcePrefix + screen.sourcePath) && <small className="project-agent-change">Agent edit</small>}
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="project-editor__objects-header">
                <h3 id="project-object-list">Objects</h3>
                <span className="muted project-editor__count">
                  {visibleObjects.length !== objects.length && `${visibleObjects.length} / `}{objects.length}
                </span>
              </div>
              {objects.length > 0 && (
                <select aria-label="Boundary filter" value={boundaryFilter}
                  onChange={(event) => setBoundaryFilter(event.currentTarget.value as typeof boundaryFilter)}>
                  <option value="all">All objects</option>
                  <option value="clipped">Clipped</option>
                  <option value="outside">Off-screen</option>
                  <option value="beyond">Outside workspace</option>
                </select>
              )}
              {objects.length > 0 && (
                <div className="project-toolbox__search">
                  <SearchIcon size={14} className="project-toolbox__search-icon" />
                  <input
                    type="search"
                    aria-label="Filter objects"
                    placeholder="Filter objects…"
                    value={objectQuery}
                    onChange={(event) => setObjectQuery(event.currentTarget.value)}
                  />
                </div>
              )}
              {visibleObjects.length > 0 ? (
                <ul className="project-editor__screens project-editor__objects" aria-labelledby="project-object-list">
                  {visibleObjects.map(({ node, target: item, depth }) => (
                    <li key={node.id} style={{ marginInlineStart: `${depth * 0.6}rem` }}>
                      <button type="button" disabled={disabled || isAmbiguous(item)}
                        aria-pressed={selectedItems.some((entry) => sameItem(entry, item))}
                        ref={resourceJump?.panel === "edit" && resourceJump.viewPath === target?.viewPath &&
                          resourceJump.object && sameItem(resourceJump.object, item) ? destination : undefined}
                        title={isAmbiguous(item) ? ambiguousName : byNode.get(node.id)?.message ?? `${item.layer} · ${node.objectType}`}
                        aria-description={isAmbiguous(item) ? ambiguousName : byNode.get(node.id)?.message}
                        onDoubleClick={() => { selectObject(item); showObjects([item]); focusCanvas(); }}
                        onClick={(event) => { selectObject(item, event.shiftKey); focusCanvas(); }}>
                        <ItemTypeIcon type={node.objectType} size={14} className="project-editor__object-icon" />
                        <span className="project-editor__item-name">{item.item}</span>
                        <BoundaryMarker finding={byNode.get(node.id)} />
                        {updatedObjects.has(node.id) && <small className="project-agent-change">Agent edit</small>}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted project-editor__empty-note">
                  {objects.length === 0 ? "No objects on this screen yet." : "No objects match this filter."}
                </p>
              )}
            </div>
          )}
        </div>
      </aside>

      {/* Center: Quick Insert strip + Canvas */}
      <div className="project-editor__canvas" ref={canvas}>
        {target && scene ? (
          <>
            <div className="project-quick-bar" role="toolbar" aria-label="Quick insert components">
              <span className="project-quick-bar__label">Insert</span>
              {QUICK_INSERT_TYPES.map((type) => {
                const label = getItemDescription(type)?.label ?? type.replace(/^Hmi/, "");
                const armed = Boolean(tool && !tool.faceplate && tool.type === type);
                return (
                  <button
                    key={type}
                    type="button"
                    className={armed ? "project-quick-bar__btn is-armed" : "project-quick-bar__btn"}
                    disabled={disabled}
                    draggable={!disabled}
                    aria-pressed={armed}
                    title={`Insert ${label} — click to place, or drag onto canvas`}
                    onDragStart={(event) => setComponentDragData(event, { type, layer: defaultLayer })}
                    onClick={() => {
                      if (armed) setPlacement(null);
                      else {
                        setPlacement({ viewPath: target.viewPath, tool: createPlacement(type, objects, defaultLayer) });
                        focusCanvas();
                      }
                    }}
                  >
                    <ItemTypeIcon type={type} size={15} />
                    <span>{label}</span>
                  </button>
                );
              })}
              <button type="button" className="btn-ghost project-quick-bar__more" onClick={openMoreComponents}>
                More…
              </button>
            </div>

            {tool && (
              <div className="project-editor__placement-banner" role="status">
                <span>Click on canvas or press <strong>Enter</strong> to place <strong>{tool.name}</strong> ({getItemDescription(tool.type)?.label ?? tool.type}).</span>
                <button type="button" className="btn-secondary" onClick={() => setPlacement(null)}>
                  <CloseIcon size={13} />
                  Cancel
                </button>
              </div>
            )}

            <ProjectObjectCanvas
              key={target.viewPath}
              scene={scene}
              revealRef={reveal}
              findings={findings}
              showBoundaries={showBoundaries}
              selected={selectedItems}
              select={selectObject}
              isAmbiguous={isAmbiguous}
              edit={(operations) => onEdit(target, operations)}
              grid={grid}
              snap={snap}
              disabled={disabled}
              place={tool ? (point) => place(tool, point) : undefined}
              onDropComponent={dropComponent}
              onDelete={selectedItems.length ? deleteSelected : undefined}
              cancelPlacement={() => setPlacement(null)}
              editPoints={Boolean(pointEditing)}
              toolbarSlot={(
                <>
                  <button type="button" className="btn-secondary" disabled={!selectedItems.length}
                    onClick={() => { showObjects(selectedItems); focusCanvas(); }}>
                    Show selected
                  </button>
                  <label className="project-editor__toolbar-check">
                    <input type="checkbox" checked={showBoundaries}
                      onChange={(event) => setShowBoundaries(event.currentTarget.checked)} />
                    Boundary overlay
                  </label>
                  <label className="project-editor__toolbar-check">
                    <input type="checkbox" checked={snap} onChange={(event) => setSnap(event.currentTarget.checked)} />
                    Snap
                  </label>
                  <label className="project-editor__toolbar-grid">
                    Grid
                    <input type="number" min={1} max={1000} step={1} value={grid}
                      onChange={(event) => {
                        const next = event.currentTarget.valueAsNumber;
                        if (Number.isInteger(next) && next >= 1 && next <= 1000) setGrid(next);
                      }} />
                    px
                  </label>
                </>
              )}
            />
          </>
        ) : (
          <div className="project-editor__no-screens">
            <p>No screens in this project yet.</p>
            <button type="button" disabled={disabled} onClick={() => setForm("create")}>
              <PlusIcon size={15} />
              New screen
            </button>
          </div>
        )}
      </div>

      {/* Right Inspector: Screen settings OR Tabbed Object Inspector */}
      <aside className="project-editor__panel project-editor__inspector" aria-labelledby="project-screen-settings">
        {target ? (
          selectedObjects.length === 0 ? (
            <div className="project-editor__inspector-scroll">
              {arrangeError && <p role="alert" className="alert">{arrangeError}</p>}
              <div className="project-editor__inspector-header">
                <span className="project-editor__inspector-icon" aria-hidden="true">
                  <SettingsIcon size={16} />
                </span>
                <div>
                  <h3 id="project-screen-settings">Screen settings</h3>
                  <p className="muted project-editor__inspector-sub">{target.screen.name}</p>
                </div>
              </div>
              <div className="project-editor__screen-actions">
                <button type="button" className="btn-secondary" onClick={() => setForm("copy")} disabled={disabled}>
                  <CopyIcon size={14} />
                  Copy
                </button>
                <button type="button" className="btn-secondary" onClick={() => setForm("rename")} disabled={disabled || !draft}>
                  <EditIcon size={14} />
                  Rename
                </button>
                <button type="button" className="btn-danger" disabled={disabled || !draft} onClick={() => {
                  if (window.confirm(`Delete screen ${target.screen.name}?`)) {
                    onScreenCommand({ op: "deleteScreen", screen: target.screen.sourcePath });
                  }
                }}>
                  <TrashIcon size={14} />
                  Delete
                </button>
              </div>
              {!draft && <p className="muted project-editor__note">Rename or delete this screen in TIA Portal.</p>}
              <ScreenSettings
                key={JSON.stringify([target.viewPath, target.screen.width, target.screen.height, target.screen.root.properties.BackColor])}
                screen={target.screen}
                disabled={disabled}
                onEdit={(operation) => onEdit(target, [operation])}
              />
              <ProjectArrangeTools
                key={`${target.viewPath}-arrange`}
                screen={target.screen}
                objects={objects}
                selected={selectedObjects}
                clipboardCount={clipboard?.data.items.length ?? 0}
                canPaste={canPaste}
                disabled={disabled}
                onEdit={(operations, onDone) => onEdit(target, operations, onDone)}
                onSelect={(items) => setSelection({ viewPath: target.viewPath, items })}
                onAlign={align}
                onCopy={copy}
                onPaste={paste}
                onDelete={selectedItems.length ? deleteSelected : undefined}
              />
              {arrangeError && <p role="alert" className="alert">{arrangeError}</p>}
            </div>
          ) : (
            <>
              <div className="project-editor__inspector-top">
                <div className="project-editor__inspector-header">
                  <span className="project-editor__inspector-icon" aria-hidden="true">
                    {object ? <ItemTypeIcon type={object.node.objectType} size={17} /> : <LayersIcon size={16} />}
                  </span>
                  <div className="project-editor__inspector-title">
                    <h3 id="project-screen-settings">
                      {object ? object.node.name : `${selectedObjects.length} objects selected`}
                    </h3>
                    <p className="muted project-editor__inspector-sub">
                      {object ? `${object.target.layer} · ${getItemDescription(object.node.objectType)?.label ?? object.node.objectType}` : "Multi-selection"}
                    </p>
                  </div>
                  {object && (
                    <button
                      type="button"
                      className="btn-ghost btn-icon"
                      aria-label="Rename object"
                      title="Rename object"
                      disabled={disabled}
                      onClick={() => setRenamingObject((current) => !current)}
                    >
                      <EditIcon size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-danger btn-icon"
                    aria-label="Delete selected"
                    title="Delete selected (Delete)"
                    disabled={disabled}
                    onClick={deleteSelected}
                  >
                    <TrashIcon size={15} />
                  </button>
                  <button
                    type="button"
                    className="btn-ghost btn-icon"
                    aria-label="Screen settings"
                    title="Deselect and show screen settings"
                    onClick={() => selectObject(null)}
                  >
                    <SettingsIcon size={15} />
                  </button>
                </div>
                <ScreenWindowTarget bundle={bundle} screen={target.screen} selected={selectedObjects} disabled={disabled}
                  onCreate={() => setForm("create")} onEdit={(operations) => onEdit(target, operations)} />
              </div>
              {renamingObject && object && (
                <form
                  key={object.node.id}
                  className="project-editor__screen-form"
                  aria-label="Rename object"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const raw = new FormData(event.currentTarget).get("objectName");
                    const name = typeof raw === "string" ? raw.trim() : "";
                    if (!name || name === object.node.name) {
                      setRenamingObject(false);
                      return;
                    }
                    onEdit(target, [{ op: "renameItem", ...object.target, name }], () => {
                      setRenamingObject(false);
                      selectObject({ item: name, layer: object.target.layer });
                      focusCanvas();
                    });
                  }}
                >
                  <label>
                    Object name
                    <input name="objectName" required autoComplete="off" defaultValue={object.node.name} disabled={disabled} />
                  </label>
                  <div className="project-editor__heading">
                    <button type="submit" disabled={disabled}>Rename</button>
                    <button type="button" className="btn-secondary" onClick={() => setRenamingObject(false)}>Cancel</button>
                  </div>
                </form>
              )}

              <div
                className="project-editor__tablist project-editor__tablist--4"
                role="tablist"
                aria-label="Inspector tabs"
                onKeyDown={(event) => moveTabFocus(
                  event,
                  INSPECTOR_TABS.map((t) => t.id),
                  activeInspectorTab,
                  (id) => setInspectorTab(id as InspectorTab),
                )}
              >
                {INSPECTOR_TABS.map(({ id, label }) => {
                  const unavailable = !object && id !== "design";
                  return (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      id={`inspector-tab-${id}`}
                      aria-selected={activeInspectorTab === id}
                      aria-controls={`inspector-panel-${id}`}
                      tabIndex={activeInspectorTab === id ? 0 : -1}
                      disabled={unavailable}
                      onClick={() => setInspectorTab(id)}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>

              <div className="project-editor__inspector-scroll">
                {arrangeError && <p role="alert" className="alert">{arrangeError}</p>}
                <BoundaryDetail finding={finding} disabled={disabled}
                  onReveal={() => { showObjects(selectedItems); focusCanvas(); }}
                  onRepair={(operation) => {
                    setArrangeError("");
                    onEdit(target, [operation], focusCanvas);
                  }} />

                {activeInspectorTab === "design" && (
                  <div role="tabpanel" id="inspector-panel-design" aria-labelledby="inspector-tab-design">
                    {object && (
                      <ProjectObjectSettings key={object.node.id} object={object} disabled={disabled}
                        onEdit={(operation) => onEdit(target, [operation])} />
                    )}
                    {object && points && (
                      <ProjectItemPoints key={JSON.stringify([object.node.id, points])} points={points}
                        minimum={object.node.objectType === "HmiPolygon" ? 3 : 2}
                        fixed={object.node.objectType === "HmiLine"} disabled={disabled} editing={Boolean(pointEditing)}
                        toggleEditing={(enabled) => setPointMode(enabled ? { viewPath: target.viewPath, item: object.target } : null)}
                        onApply={(next) => onEdit(target, [{ op: "setItemPoints", ...object.target, points: next }])} />
                    )}
                    {object && object.node.objectType === "HmiFaceplateContainer" && (
                      <FaceplateTypeForm
                        key={`${object.node.id}-${object.node.faceplateType ?? ""}`}
                        bundle={bundle}
                        object={object}
                        registryFaceplates={registryFaceplates}
                        disabled={disabled}
                        onSelectType={(token, registryOption) => {
                          if (onSetFaceplateType) {
                            onSetFaceplateType(target, object, token, registryOption);
                          } else {
                            onEdit(target, [{ op: "setTypedProperty", ...object.target, path: ["ContainedType"], value: token }]);
                          }
                        }}
                      />
                    )}
                    <ProjectPropertyEditor bundle={bundle} selected={selectedObjects} disabled={disabled}
                      onEdit={(operations) => onEdit(target, operations)} />
                    <ProjectTextFontEditor bundle={bundle} screen={target.screen} selected={selectedObjects} disabled={disabled}
                      onEdit={(operations) => onEdit(target, operations)} />
                    <ProjectArrangeTools
                      key={`${target.viewPath}-arrange`}
                      screen={target.screen}
                      objects={objects}
                      selected={selectedObjects}
                      clipboardCount={clipboard?.data.items.length ?? 0}
                      canPaste={canPaste}
                      disabled={disabled}
                      onEdit={(operations, onDone) => onEdit(target, operations, onDone)}
                      onSelect={(items) => setSelection({ viewPath: target.viewPath, items })}
                      onAlign={align}
                      onCopy={copy}
                      onPaste={paste}
                      onDelete={deleteSelected}
                    />
                  </div>
                )}

                {activeInspectorTab === "data" && object && (
                  <div role="tabpanel" id="inspector-panel-data" aria-labelledby="inspector-tab-data">
                    <ProjectBindingEditor key={`${object.node.id}-binding`} bundle={bundle} screen={target.screen} object={object}
                      disabled={disabled} onEdit={(operations) => onEdit(target, operations)} />
                    {object.node.objectType === "HmiFaceplateContainer" && (
                      <ProjectFaceplateEditor bundle={bundle} screen={target.screen} object={object} disabled={disabled}
                        onEdit={(operation) => onEdit(target, [operation])} />
                    )}
                  </div>
                )}

                {activeInspectorTab === "events" && object && (
                  <div role="tabpanel" id="inspector-panel-events" aria-labelledby="inspector-tab-events">
                    <ProjectScriptEditor key={`${object.node.id}-script`} bundle={bundle} screen={target.screen} object={object}
                      disabled={disabled} />
                  </div>
                )}

                {activeInspectorTab === "series" && object && (
                  <div role="tabpanel" id="inspector-panel-series" aria-labelledby="inspector-tab-series">
                    <ProjectSeriesEditor object={object} disabled={disabled} onPreview={previewSeries}
                      onApply={(operation, onDone) => onEdit(target, [operation], onDone)} />
                  </div>
                )}
              </div>
            </>
          )
        ) : (
          <div className="project-editor__inspector-scroll">
            <h3 id="project-screen-settings">Screen settings</h3>
            <p className="muted">Create a screen to configure its dimensions and background.</p>
          </div>
        )}
      </aside>
    </div>
  );
}
