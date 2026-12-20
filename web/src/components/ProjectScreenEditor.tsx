import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { OpenedBundle } from "../bundle";
import { readItemPoints } from "../editor/itemGeometryEdits";
import type { DuplicateSeriesOperation, SeriesPreviewRow } from "../editor/itemSeries";
import { externalProjectItemId } from "../editor/projectExternalChanges";
import {
  projectScreenRoots, projectSourcePrefix, screenFontSuffix, screenSuffix, screenTextSuffix,
} from "../editor/projectScreenLifecycle";
import type { ProjectScreenCommand } from "../editor/projectScreens";
import type { ScreenEditOperation } from "../editor/screenEdits";
import type { ScreenView } from "../generated/types";
import type { RenderPoint } from "../render/normalize";
import { parseColor } from "../render/normalize/values";
import { ProjectObjectCanvas, type EditorItemTarget } from "./ProjectObjectCanvas";
import { ProjectArrangeTools } from "./ProjectArrangeTools";
import { ProjectBindingEditor } from "./ProjectBindingEditor";
import { ProjectFaceplateEditor } from "./ProjectFaceplateEditor";
import { ProjectItemPoints } from "./ProjectItemPoints";
import { ProjectPropertyEditor } from "./ProjectPropertyEditor";
import { ProjectScriptEditor } from "./ProjectScriptEditor";
import { ProjectSeriesEditor } from "./ProjectSeriesEditor";
import { ProjectTextFontEditor } from "./ProjectTextFontEditor";
import {
  canArrangeObject, placeObject, projectObjects, ProjectObjectSettings, ProjectObjectTools, type Placement,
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
  disabled: boolean;
  external?: readonly string[] | undefined;
  onSelect: (path: string) => void;
  onScreenCommand: (command: ProjectScreenCommand, onDone?: () => void) => void;
  onEdit: (target: ScreenSelection, operations: readonly ScreenEditOperation[], onDone?: () => void) => void;
  onScriptEdit: (target: ScreenSelection, operations: readonly ScreenEditOperation[]) => void;
  onPreviewSeries: (target: ScreenSelection, operation: DuplicateSeriesOperation) => Promise<readonly SeriesPreviewRow[]>;
}

type ScreenForm = "create" | "copy" | "rename";

type ClipboardOperation = Extract<ScreenEditOperation, { op: "pasteItems" }>;

interface ScreenClipboard {
  device: string;
  data: ClipboardOperation["clipboard"];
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
      <label>Width <input type="number" name="width" min={1} max={2_147_483_647} step={1} required defaultValue={screen.width} disabled={disabled} /></label>
      <label>Height <input type="number" name="height" min={1} max={2_147_483_647} step={1} required defaultValue={screen.height} disabled={disabled} /></label>
      <label>Background <input type="color" name="background" defaultValue={background} disabled={disabled} /></label>
      <button type="submit" disabled={disabled}>Apply screen settings</button>
    </form>
  );
}

export function ProjectScreenEditor({
  bundle, draftViews, selected, disabled, external, onSelect, onScreenCommand, onEdit, onScriptEdit, onPreviewSeries,
}: ScreenEditorProps) {
  const [form, setForm] = useState<ScreenForm | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const copyRequest = useRef(0);
  const [selection, setSelection] = useState<{ viewPath: string; items: readonly EditorItemTarget[] } | null>(null);
  const [placement, setPlacement] = useState<{ viewPath: string; tool: Placement } | null>(null);
  const [clipboard, setClipboard] = useState<ScreenClipboard | null>(null);
  const [arrangeError, setArrangeError] = useState("");
  const [pointMode, setPointMode] = useState<{ viewPath: string; item: EditorItemTarget } | null>(null);
  const [grid, setGrid] = useState(10);
  const [snap, setSnap] = useState(true);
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
  const objects = target ? projectObjects(target.screen) : [];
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
      const object = objects.find((candidate) => sameItem(candidate.target, item));
      return object ? [object] : [];
    }) : [];
  const object = selectedObjects.length === 1 ? selectedObjects[0] : undefined;
  const selectedItems = selectedObjects.map(({ target }) => target);
  const tool = placement?.viewPath === target?.viewPath ? placement?.tool : undefined;
  const pointEditing = pointMode && object && pointMode.viewPath === target?.viewPath && sameItem(pointMode.item, object.target);
  const points = object ? readItemPoints(object.node.objectType, object.node.properties) : null;
  const canPaste = Boolean(clipboard && target && clipboard.device === clipboardDevice(target.screen));
  const formHeading = form === "copy" ? "Copy screen" : form === "rename" ? "Rename screen" : "New screen";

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
    canvas.current?.querySelector<HTMLElement>("[data-project-canvas]")?.focus();
  }

  function place(placementTool: Placement, point: RenderPoint): void {
    if (!target) return;
    const operations: ScreenEditOperation[] = target.screen.root.children.length ? [] : [{ op: "createLayer", index: 0 }];
    operations.push(placeObject(placementTool, point));
    onEdit(target, operations, () => {
      setPlacement(null);
      selectObject({ item: placementTool.name, layer: placementTool.layer || "Layer_0" });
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

  return (
    <div className="project-editor" onKeyDown={(event) => {
      if (disabled || (!event.ctrlKey && !event.metaKey) ||
          event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement ||
          event.target instanceof HTMLSelectElement) return;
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
      <section className="project-editor__panel" aria-labelledby="project-screen-list">
        <div className="project-editor__heading">
          <h3 id="project-screen-list">Screens</h3>
          <button type="button" onClick={() => setForm("create")} disabled={disabled}>New screen</button>
        </div>
        {screens.length > 0 && (
          <ul className="project-editor__screens">
            {screens.map(({ screen, viewPath }) => (
              <li key={viewPath}>
                <button type="button" disabled={disabled} aria-pressed={target?.viewPath === viewPath} title={screen.sourcePath}
                  onClick={() => { setForm(null); setPlacement(null); onSelect(viewPath); }}>
                  {screen.name}
                  {external?.includes(projectSourcePrefix + screen.sourcePath) && <small className="project-agent-change">Agent edit</small>}
                </button>
              </li>
            ))}
          </ul>
        )}
        {form && (
          <form className="project-editor__fields" key={form} onSubmit={submit} aria-label={formHeading}>
            <label>Screen name <input ref={nameInput} name="screenName" required autoComplete="off"
              defaultValue={form === "rename" ? target?.screen.name : ""} /></label>
            {form === "create" && <>
              {screenRoots.length > 1 && <label>HMI device <select name="directory"
                defaultValue={target ? projectScreenRoots([target.screen.sourcePath])[0] : undefined}>
                {screenRoots.map((root) => <option key={root} value={root}>{root}</option>)}
              </select></label>}
              <label>Initial width <input name="width" type="number" min={1} max={2_147_483_647} required defaultValue={1024} /></label>
              <label>Initial height <input name="height" type="number" min={1} max={2_147_483_647} required defaultValue={600} /></label>
            </>}
            <div className="project-editor__heading">
              <button type="submit" disabled={disabled}>{formHeading}</button>
              <button type="button" className="project-editor__secondary" onClick={() => setForm(null)}>Cancel</button>
            </div>
          </form>
        )}
        {objects.length > 0 && (
          <>
            <h3 id="project-object-list">Objects</h3>
            <ul className="project-editor__screens project-editor__objects" aria-labelledby="project-object-list">
              {objects.map(({ node, target: item, depth }) => (
                <li key={node.id} style={{ marginInlineStart: `${depth * 0.65}rem` }}>
                  <button type="button" disabled={disabled} aria-pressed={selectedItems.some((entry) => sameItem(entry, item))}
                    title={`${item.layer} · ${node.objectType}`} onClick={(event) => { selectObject(item, event.shiftKey); focusCanvas(); }}>
                    {item.item}
                    {updatedObjects.has(node.id) && <small className="project-agent-change">Agent edit</small>}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      <div className="project-editor__canvas" ref={canvas}>
        {target && scene ? <>
          <div className="project-editor__canvas-options">
            <label><input type="checkbox" checked={snap} onChange={(event) => setSnap(event.currentTarget.checked)} /> Snap</label>
            <label>Grid <input type="number" min={1} max={1000} step={1} value={grid}
              onChange={(event) => {
                const next = event.currentTarget.valueAsNumber;
                if (Number.isInteger(next) && next >= 1 && next <= 1000) setGrid(next);
              }} /> px</label>
            {tool && <span role="status">Click the canvas or press Enter to place {tool.name}.</span>}
          </div>
          <ProjectObjectCanvas key={target.viewPath} scene={scene}
            selected={selectedItems} select={selectObject} edit={(operations) => onEdit(target, operations)}
            grid={grid} snap={snap} disabled={disabled} place={tool ? (point) => place(tool, point) : undefined}
            cancelPlacement={() => setPlacement(null)} editPoints={Boolean(pointEditing)} />
        </> : <p>No screens yet.</p>}
      </div>
      <section className="project-editor__panel" aria-labelledby="project-screen-settings">
        <h3 id="project-screen-settings">Screen settings</h3>
        {target && <>
          <div className="project-editor__screen-actions">
            <button type="button" onClick={() => setForm("copy")} disabled={disabled}>Copy</button>
            <button type="button" onClick={() => setForm("rename")} disabled={disabled || !draft}>Rename</button>
            <button type="button" disabled={disabled || !draft} onClick={() => {
              if (window.confirm(`Delete screen ${target.screen.name}?`)) {
                onScreenCommand({ op: "deleteScreen", screen: target.screen.sourcePath });
              }
            }}>Delete</button>
          </div>
          {!draft && <p className="muted">Rename or delete this screen in TIA Portal.</p>}
          <ScreenSettings key={JSON.stringify([target.viewPath, target.screen.width, target.screen.height, target.screen.root.properties.BackColor])}
            screen={target.screen} disabled={disabled} onEdit={(operation) => onEdit(target, [operation])} />
          <h3>Place object</h3>
          <ProjectObjectTools key={target.viewPath} bundle={bundle} screen={target.screen} objects={objects} disabled={disabled} placing={Boolean(tool)}
            onPlace={place} onArm={(nextTool) => {
              setPlacement({ viewPath: target.viewPath, tool: nextTool });
              focusCanvas();
            }} onCancel={() => setPlacement(null)} />
          <ProjectArrangeTools key={`${target.viewPath}-arrange`} screen={target.screen} objects={objects} selected={selectedObjects}
            clipboardCount={clipboard?.data.items.length ?? 0} canPaste={canPaste} disabled={disabled}
            onEdit={(operations, onDone) => onEdit(target, operations, onDone)}
            onSelect={(items) => setSelection({ viewPath: target.viewPath, items })}
            onAlign={align} onCopy={copy} onPaste={paste} />
          {arrangeError && <p role="alert" className="alert">{arrangeError}</p>}
          {object && <>
            <h3>{object.node.name}</h3>
            <ProjectObjectSettings key={object.node.id} object={object} disabled={disabled}
              onEdit={(operation) => onEdit(target, [operation])} />
            <ProjectBindingEditor key={`${object.node.id}-binding`} bundle={bundle} screen={target.screen} object={object}
              disabled={disabled} onEdit={(operations) => onEdit(target, operations)} />
            <ProjectScriptEditor key={`${object.node.id}-script`} bundle={bundle} screen={target.screen} object={object}
              disabled={disabled} onEdit={(operations) => onScriptEdit(target, operations)} />
            <ProjectSeriesEditor object={object} disabled={disabled} onPreview={previewSeries}
              onApply={(operation, onDone) => onEdit(target, [operation], onDone)} />
            {object.node.objectType === "HmiFaceplateContainer" && (
              <ProjectFaceplateEditor bundle={bundle} screen={target.screen} object={object} disabled={disabled}
                onEdit={(operation) => onEdit(target, [operation])} />
            )}
            {points && (
              <ProjectItemPoints key={JSON.stringify([object.node.id, points])} points={points}
                minimum={object.node.objectType === "HmiPolygon" ? 3 : 2}
                fixed={object.node.objectType === "HmiLine"} disabled={disabled} editing={Boolean(pointEditing)}
                toggleEditing={(enabled) => setPointMode(enabled ? { viewPath: target.viewPath, item: object.target } : null)}
                onApply={(next) => onEdit(target, [{ op: "setItemPoints", ...object.target, points: next }])} />
            )}
          </>}
          {selectedObjects.length > 0 && (
            <ProjectPropertyEditor bundle={bundle} selected={selectedObjects} disabled={disabled}
              onEdit={(operations) => onEdit(target, operations)} />
          )}
        </>}
      </section>
      {target && selectedObjects.length > 0 && (
        <ProjectTextFontEditor bundle={bundle} screen={target.screen} selected={selectedObjects} disabled={disabled}
          onEdit={(operations) => onEdit(target, operations)} />
      )}
    </div>
  );
}
