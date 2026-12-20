import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { OpenedBundle } from "../bundle";
import { projectScreenRoots } from "../editor/projectScreenLifecycle";
import type { ProjectScreenCommand } from "../editor/projectScreens";
import type { ScreenEditOperation } from "../editor/screenEdits";
import type { ScreenView } from "../generated/types";
import { createLiveResolver } from "../render/bindings";
import { TagStore } from "../render/bindings/tagStore";
import { normalizeBundle } from "../render/normalize";
import { parseColor } from "../render/normalize/values";
import { ScreenScene } from "../render/view/ScreenScene";
import { buildViewScene, prepareBundleTagAliases } from "../render/view/scene";
import { RenderViewport } from "./RenderViewport";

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
  onEdit: (target: ScreenSelection, operations: readonly ScreenEditOperation[]) => void;
}

type ScreenForm = "create" | "copy" | "rename";

function readName(form: HTMLFormElement): string {
  const value = new FormData(form).get("screenName");
  return typeof value === "string" ? value.trim() : "";
}

function ProjectScreenCanvas({ bundle, target }: { bundle: OpenedBundle; target: ScreenView }) {
  const language = bundle.manifest.languages[0] ?? "";
  const scene = useMemo(() => {
    const model = normalizeBundle(bundle);
    const screen = model.screens.find(({ sourcePath }) => sourcePath === target.sourcePath);
    if (!screen) return undefined;
    const resolver = createLiveResolver(new TagStore(bundle.tagTables, language), bundle.lists);
    prepareBundleTagAliases(model, resolver);
    return buildViewScene(screen, model, bundle.entries, undefined, { mode: "editor", visibility: new Map() }, {
      resolver, scriptsRunning: false,
    });
  }, [bundle, language, target.sourcePath]);
  if (!scene) return null;
  return (
    <RenderViewport width={target.width} height={target.height} overlay={null} compare={false}>
      <ScreenScene scene={scene} language={language} selection={null} selectItem={() => {}} />
    </RenderViewport>
  );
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
  const screens = bundle.screens.flatMap((screen, index): ScreenSelection[] => {
    const viewPath = bundle.manifest.contents.screens[index];
    return viewPath ? [{ screen, viewPath }] : [];
  });
  const target = screens.find(({ viewPath }) => viewPath === selected) ?? screens[0];
  const screenRoots = projectScreenRoots(screens.map(({ screen }) => screen.sourcePath));
  const draft = target ? draftViews.has(target.viewPath) : false;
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
                  onClick={() => { setForm(null); onSelect(viewPath); }}>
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
      </section>
      <div className="project-editor__canvas" aria-label="Screen canvas">
        {target ? <ProjectScreenCanvas bundle={bundle} target={target.screen} /> : <p>No screens yet.</p>}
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
        </>}
      </section>
    </div>
  );
}
