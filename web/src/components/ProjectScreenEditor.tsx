import { useEffect, useRef, useState, type FormEvent } from "react";
import type { OpenedBundle } from "../bundle";
import { projectScreenRoots } from "../editor/projectScreenLifecycle";
import type { ProjectScreenCommand } from "../editor/projectScreens";
import type { ScreenEditOperation } from "../editor/screenEdits";
import type { ScreenView } from "../generated/types";
import type { RenderPoint } from "../render/normalize";
import { parseColor } from "../render/normalize/values";
import { ProjectObjectCanvas, type EditorItemTarget } from "./ProjectObjectCanvas";
import { placeObject, projectObjects, ProjectObjectSettings, ProjectObjectTools, type Placement } from "./ProjectObjectTools";

interface ScreenSelection {
  viewPath: string;
  screen: ScreenView;
}

interface ScreenEditorProps {
  bundle: OpenedBundle;
  draftViews: ReadonlySet<string>;
  selected: string | null;
  disabled: boolean;
  onSelect: (path: string) => void;
  onScreenCommand: (command: ProjectScreenCommand, onDone?: () => void) => void;
  onEdit: (target: ScreenSelection, operations: readonly ScreenEditOperation[], onDone?: () => void) => void;
}

type ScreenForm = "create" | "copy" | "rename";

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

export function ProjectScreenEditor({ bundle, draftViews, selected, disabled, onSelect, onScreenCommand, onEdit }: ScreenEditorProps) {
  const [form, setForm] = useState<ScreenForm | null>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{ viewPath: string; object: EditorItemTarget } | null>(null);
  const [placement, setPlacement] = useState<{ viewPath: string; tool: Placement } | null>(null);
  const [grid, setGrid] = useState(10);
  const [snap, setSnap] = useState(true);
  const screens = bundle.screens.flatMap((screen, index): ScreenSelection[] => {
    const viewPath = bundle.manifest.contents.screens[index];
    return viewPath ? [{ screen, viewPath }] : [];
  });
  const target = screens.find(({ viewPath }) => viewPath === selected) ?? screens[0];
  const screenRoots = projectScreenRoots(screens.map(({ screen }) => screen.sourcePath));
  const draft = target ? draftViews.has(target.viewPath) : false;
  const objects = target ? projectObjects(target.screen) : [];
  const object = selection && selection.viewPath === target?.viewPath
    ? objects.find(({ target: item }) => item.item === selection.object.item && item.layer === selection.object.layer)
    : undefined;
  const tool = placement?.viewPath === target?.viewPath ? placement?.tool : undefined;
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

  function selectObject(item: EditorItemTarget | null): void {
    setSelection(item && target ? { viewPath: target.viewPath, object: item } : null);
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

  return (
    <div className="project-editor">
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
                  <button type="button" disabled={disabled} aria-pressed={object?.node.id === node.id}
                    title={`${item.layer} · ${node.objectType}`} onClick={() => { selectObject(item); focusCanvas(); }}>
                    {item.item}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </section>
      <div className="project-editor__canvas" ref={canvas}>
        {target ? <>
          <div className="project-editor__canvas-options">
            <label><input type="checkbox" checked={snap} onChange={(event) => setSnap(event.currentTarget.checked)} /> Snap</label>
            <label>Grid <input type="number" min={1} max={1000} step={1} value={grid}
              onChange={(event) => {
                const next = event.currentTarget.valueAsNumber;
                if (Number.isInteger(next) && next >= 1 && next <= 1000) setGrid(next);
              }} /> px</label>
            {tool && <span role="status">Click the canvas or press Enter to place {tool.name}.</span>}
          </div>
          <ProjectObjectCanvas key={target.viewPath} bundle={bundle} target={target.screen}
            selected={object?.target ?? null} select={selectObject} edit={(operations) => onEdit(target, operations)}
            grid={grid} snap={snap} disabled={disabled} place={tool ? (point) => place(tool, point) : undefined}
            cancelPlacement={() => setPlacement(null)} />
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
          <ProjectObjectTools key={target.viewPath} screen={target.screen} objects={objects} disabled={disabled} placing={Boolean(tool)}
            onPlace={place} onArm={(nextTool) => {
              setPlacement({ viewPath: target.viewPath, tool: nextTool });
              focusCanvas();
            }} onCancel={() => setPlacement(null)} />
          {object && <>
            <h3>{object.node.name}</h3>
            <ProjectObjectSettings key={object.node.id} object={object} disabled={disabled}
              onEdit={(operation) => onEdit(target, [operation])} />
          </>}
        </>}
      </section>
    </div>
  );
}
