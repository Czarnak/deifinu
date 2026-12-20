import { parse } from "acorn";
import { useMemo, useState, type FormEvent } from "react";
import type { OpenedBundle } from "../bundle";
import { getItemDescription } from "../editor/catalogue";
import { supportsPropertyScript } from "../editor/itemPropertyScripts";
import type { EventAction, EventScriptImport } from "../editor/objectEditOperations";
import { eventActionBody, itemEventParameters, proposeEventScriptImport, readEventExport, type ReadyEventAction } from "../editor/objectEvents";
import { findProjectBindingTag, projectBindingTags, type ProjectBindingTag } from "../editor/projectBindingInventory";
import type { ScreenEditOperation } from "../editor/screenEdits";
import { isTypedPropertyDynamic } from "../editor/typedProperties";
import type { ScreenView } from "../generated/types";
import { integerWidth, isRealType, isTextType, scalarType } from "../render/bindings/scalarValues";
import { deviceScope } from "../render/bindings/tagValues";
import { numberValue, record, stringValue } from "../render/normalize/values";
import type { ScreenScripts, ScriptDynamization, ScriptModule } from "../scripts/scriptCatalog";
import type { EditorObject } from "./ProjectObjectTools";
import "./projectScriptEditor.css";

type EventMode = "script" | ReadyEventAction["kind"];

interface ScriptEditorProps {
  bundle: OpenedBundle;
  screen: ScreenView;
  object: EditorObject;
  disabled: boolean;
  onEdit: (operations: readonly ScreenEditOperation[]) => void;
}

interface CapturedBody {
  body: string;
  parameters?: string;
}

function functionBody(source: string | undefined): CapturedBody | undefined {
  if (!source) return undefined;
  try {
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const statement = ast.body.length === 1 ? ast.body[0] : undefined;
    const declaration = statement?.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "FunctionDeclaration") return undefined;
    const body = source.slice(declaration.body.start + 1, declaration.body.end - 1);
    const parameters = declaration.params.map((parameter) => source.slice(parameter.start, parameter.end)).join(", ");
    return { body: body.replace(/^(?:\r\n|\n|\r)/u, "").replace(/(?:\r\n|\n|\r)[\t ]*$/u, ""), parameters };
  } catch {
    return undefined;
  }
}

function syntaxError(script: string, parameters: string, event: boolean): string | null {
  const name = "Deifinu_SyntaxCheck";
  try {
    const ast = parse(`export ${event ? "async " : ""}function ${name}(${parameters}) {\n${script}\n}`,
      { ecmaVersion: "latest", sourceType: "module" });
    const statement = ast.body[0];
    if (ast.body.length === 1 && statement?.type === "ExportNamedDeclaration" &&
        statement.declaration?.type === "FunctionDeclaration" && statement.declaration.id?.name === name) return null;
    return "Enter the statements for a single JavaScript body.";
  } catch (error) {
    if (error instanceof RangeError) return "The JavaScript is nested too deeply to check.";
    if (!(error instanceof SyntaxError)) throw error;
    const location = record(record(error)?.loc);
    const message = error.message.replace(/\s*\(\d+:\d+\)$/u, "");
    return typeof location?.line === "number" && typeof location.column === "number"
      ? `Line ${Math.max(1, location.line - 1)}, column ${location.column + 1} · ${message}` : message;
  }
}

function knownScreens(bundle: OpenedBundle, screen: ScreenView): string[] {
  const device = deviceScope(screen.sourcePath, "screens");
  if (device === undefined) return [];
  const names = new Map<string, { name: string; count: number }>();
  for (const candidate of bundle.screens) {
    if (deviceScope(candidate.sourcePath, "screens") !== device) continue;
    const key = candidate.name.toLowerCase();
    names.set(key, { name: candidate.name, count: (names.get(key)?.count ?? 0) + 1 });
  }
  return [...names.values()].filter(({ count }) => count === 1).map(({ name }) => name).sort((a, b) => a.localeCompare(b));
}

function writableTag(tag: ProjectBindingTag): boolean {
  return !tag.structured && (scalarType(tag.dataType) === "bool" || integerWidth(tag.dataType) !== undefined ||
    isRealType(tag.dataType) || isTextType(tag.dataType));
}

function readyTagValue(tag: ProjectBindingTag, text: string): string | number | boolean | undefined {
  if (scalarType(tag.dataType) === "bool") return text === "true" ? true : text === "false" ? false : undefined;
  const width = integerWidth(tag.dataType);
  if (width !== undefined) {
    if (!/^[+-]?\d{1,20}$/u.test(text)) return undefined;
    const exact = BigInt(text);
    const span = 1n << BigInt(width < 0 ? -width : width - 1);
    if (exact < (width < 0 ? 0n : -span) || exact >= span) return undefined;
    const comparison = Number(exact);
    return Number.isSafeInteger(comparison) ? comparison : exact.toString();
  }
  if (isRealType(tag.dataType)) return numberValue(text);
  return isTextType(tag.dataType) ? text : undefined;
}

function scriptHandler(object: EditorObject, event: string) {
  const handlers = record(object.node.properties.EventHandlers);
  const matches = Object.values(handlers ?? {}).map(record)
    .filter((handler) => stringValue(handler?.EventName)?.replace(/^\./u, "") === event);
  return matches.length === 1 ? matches[0] : undefined;
}

function capturedEvent(bundle: OpenedBundle, object: EditorObject, event: string, programs: ScreenScripts | undefined) {
  const target = programs?.events.find((entry) => entry.event === event && entry.itemId === object.node.id);
  if (!target) return undefined;
  const handler = scriptHandler(object, event);
  const module = target.moduleId ? bundle.scriptCatalog.modules.get(target.moduleId) : programs?.eventModule;
  const reference = stringValue(handler?.Script);
  const ready = module && reference ? readEventExport(module.source, reference, stringValue(handler?.ESOrigin)) : undefined;
  const captured = functionBody(target.source);
  return {
    name: target.functionName,
    body: ready?.body ?? captured?.body,
    parameters: captured?.parameters,
    action: ready?.action,
  };
}

function CodeBody({ label, body, setBody, parameters, disabled, error }: {
  label: string;
  body: string;
  setBody: (body: string) => void;
  parameters: string | undefined;
  disabled: boolean;
  error: string | null;
}) {
  return (
    <>
      <label className="project-script-editor__field">
        <span>{label}</span>
        <textarea value={body} rows={7} spellCheck={false} disabled={disabled}
          onChange={(change) => setBody(change.currentTarget.value)} />
      </label>
      {parameters !== undefined && <p className="muted project-script-editor__feedback">Parameters · <code>{parameters}</code></p>}
      {error ? <p className="project-script-editor__feedback project-script-editor__error" role="status">{error}</p>
        : parameters !== undefined && body.trim()
          ? <p className="project-script-editor__feedback muted" role="status">Syntax valid</p> : null}
    </>
  );
}

function EventForm({ event, existing, screens, tags, globals, moduleSource, object, onEdit, disabled }: {
  event: string;
  existing: ReturnType<typeof capturedEvent>;
  screens: readonly string[];
  tags: readonly ProjectBindingTag[];
  globals: ReadonlyMap<string, ScriptModule>;
  moduleSource: string;
  object: EditorObject;
  onEdit: ScriptEditorProps["onEdit"];
  disabled: boolean;
}) {
  const fieldMode = object.node.properties.IOFieldType;
  const inputEnabled = event !== "InputFinished" || fieldMode === undefined || fieldMode === "InputOutput";
  const parameters = inputEnabled ? itemEventParameters(event) : undefined;
  const [mode, setMode] = useState<EventMode>(parameters ? existing?.action?.kind ?? "script" : "script");
  const [body, setBody] = useState(existing?.body ?? "");
  const [imports, setImports] = useState<readonly EventScriptImport[]>([]);
  const [screenName, setScreenName] = useState(existing?.action?.kind === "changeScreen" ? existing.action.screen : "");
  const [tagName, setTagName] = useState(existing?.action?.kind === "setTag" ? existing.action.tag : "");
  const [value, setValue] = useState(existing?.action?.kind === "setTag" ? String(existing.action.value) : "");
  const selectedTag = findProjectBindingTag(tags, tagName);
  const tagValue = selectedTag ? readyTagValue(selectedTag, value) : undefined;
  const ready: ReadyEventAction | undefined = mode === "changeScreen" && screens.includes(screenName)
    ? { kind: "changeScreen", screen: screenName }
    : mode === "setTag" && selectedTag && tagValue !== undefined ? { kind: "setTag", tag: selectedTag.name, value: tagValue } : undefined;
  const error = useMemo(() => mode === "script" && parameters !== undefined && body.trim() ? syntaxError(body, parameters, true) : null,
    [body, mode, parameters]);
  const action: EventAction | undefined = mode === "script" && parameters !== undefined && body.trim() && !error
    ? { kind: "script", script: body, ...(imports.length > 0 && { imports }) } : ready;
  const same = action?.kind === "script" ? !existing?.action && action.script === existing?.body && imports.length === 0 :
    JSON.stringify(action) === JSON.stringify(existing?.action);
  const canApply = !disabled && parameters !== undefined && action !== undefined && !same;
  const bool = selectedTag && scalarType(selectedTag.dataType) === "bool";
  const numeric = selectedTag && (integerWidth(selectedTag.dataType) !== undefined || isRealType(selectedTag.dataType));

  function apply(eventForm: FormEvent<HTMLFormElement>): void {
    eventForm.preventDefault();
    if (canApply && action) onEdit([{ op: "setEvent", ...object.target, event, action }]);
  }

  function changeMode(value: string): void {
    if (value !== "script" && value !== "changeScreen" && value !== "setTag") return;
    if (value === "script" && ready) setBody(eventActionBody(ready));
    setMode(value);
  }

  function addImport(name: string): void {
    if (!globals.has(name) || imports.some(({ module }) => module === name)) return;
    setImports([...imports, proposeEventScriptImport(name, moduleSource, body, imports)]);
  }

  return (
    <form className="project-script-editor__form" onSubmit={apply}>
      {existing?.name && <p className="muted project-script-editor__feedback">Current handler · <code>{existing.name}</code></p>}
      {parameters === undefined ? (
        <p className="muted">{inputEnabled ? "Editing this event requires a verified WinCC handler signature."
          : "InputFinished requires an input-enabled IO field."}</p>
      ) : (
        <label className="project-script-editor__field">
          <span>Action</span>
          <select value={mode} disabled={disabled} onChange={(change) => changeMode(change.currentTarget.value)}>
            <option value="script">JavaScript</option>
            <option value="changeScreen">Change screen</option>
            <option value="setTag">Set tag</option>
          </select>
        </label>
      )}
      {mode === "script" && (parameters !== undefined || existing?.body !== undefined) && (
        <>
          {parameters && existing?.parameters !== undefined && existing.parameters !== parameters &&
            <p className="muted project-script-editor__feedback">The captured handler used parameters · <code>{existing.parameters}</code></p>}
          <CodeBody label="Event JavaScript" body={body} setBody={setBody} disabled={disabled || parameters === undefined}
            parameters={parameters} error={error} />
          {parameters !== undefined && globals.size > 0 && (
            <label className="project-script-editor__field">
              <span>Import global script</span>
              <select value="" disabled={disabled} onChange={(change) => addImport(change.currentTarget.value)}>
                <option value="">Select a script module</option>
                {[...globals.keys()].filter((name) => !imports.some(({ module }) => module === name)).sort().map((name) =>
                  <option value={name} key={name}>{name}</option>)}
              </select>
            </label>
          )}
          {imports.length > 0 && (
            <ul aria-label="Selected global script imports">
              {imports.map(({ module, alias }) => (
                <li key={module}>
                  <code>{alias}</code> from {module}
                  <button type="button" disabled={disabled} aria-label={`Remove ${module} import`}
                    onClick={() => setImports(imports.filter((entry) => entry.module !== module))}>Remove</button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {mode === "changeScreen" && (
        <label className="project-script-editor__field">
          <span>Destination screen</span>
          <select value={screens.includes(screenName) ? screenName : ""} required disabled={disabled}
            onChange={(change) => setScreenName(change.currentTarget.value)}>
            <option value="" disabled>{screens.length ? "Select a screen" : "No captured screens for this HMI device"}</option>
            {screens.map((name) => <option value={name} key={name}>{name}</option>)}
          </select>
        </label>
      )}
      {mode === "setTag" && (
        <>
          <label className="project-script-editor__field">
            <span>Captured tag</span>
            <select value={selectedTag?.name ?? ""} required disabled={disabled} onChange={(change) => {
              const next = findProjectBindingTag(tags, change.currentTarget.value);
              setTagName(change.currentTarget.value);
              setValue(next && scalarType(next.dataType) === "bool" ? "false" : "");
            }}>
              <option value="" disabled>{tags.length ? "Select a tag" : "No writable captured tags for this HMI device"}</option>
              {tags.map(({ name, dataType }) => <option value={name} key={name}>{name} · {dataType}</option>)}
            </select>
          </label>
          {bool ? (
            <label className="project-script-editor__field">
              <span>Tag value</span>
              <select value={value} disabled={disabled} onChange={(change) => setValue(change.currentTarget.value)}>
                <option value="false">False</option>
                <option value="true">True</option>
              </select>
            </label>
          ) : selectedTag && (
            <label className="project-script-editor__field">
              <span>Tag value</span>
              <input value={value} inputMode={numeric ? "decimal" : "text"} disabled={disabled}
                onChange={(change) => setValue(change.currentTarget.value)} />
            </label>
          )}
          {selectedTag && value && tagValue === undefined &&
            <p className="muted project-script-editor__feedback">Enter a value that fits {selectedTag.dataType}.</p>}
        </>
      )}
      <div className="project-script-editor__actions">
        <button type="submit" disabled={!canApply}>Apply event</button>
        {existing && <button type="button" disabled={disabled}
          onClick={() => onEdit([{ op: "setEvent", ...object.target, event, action: null }])}>Remove handler</button>}
      </div>
    </form>
  );
}

const propertyParameters = "item, triggerDataSet";

function PropertyForm({ object, property, existing, onEdit, disabled }: {
  object: EditorObject;
  property: string;
  existing: ScriptDynamization | undefined;
  onEdit: ScriptEditorProps["onEdit"];
  disabled: boolean;
}) {
  const captured = functionBody(existing?.source);
  const [body, setBody] = useState(captured?.body ?? "");
  const incompatible = existing ? existing.trigger.kind !== "automatic" : isTypedPropertyDynamic(object.node.properties, [property]);
  const error = useMemo(() => body.trim() ? syntaxError(body, propertyParameters, false) : null, [body]);
  const canApply = !disabled && !incompatible && Boolean(body.trim()) && body !== captured?.body && !error;

  function apply(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (canApply) onEdit([{ op: "setPropertyScript", ...object.target, property, script: body }]);
  }

  return (
    <form className="project-script-editor__form" onSubmit={apply}>
      {existing?.functionName && <p className="muted project-script-editor__feedback">Current script · <code>{existing.functionName}</code></p>}
      {incompatible ? <p className="muted project-script-editor__feedback">This property already has a different type of dynamic binding.</p>
        : <p className="muted project-script-editor__feedback">Return the new property value from the script.</p>}
      {captured?.parameters !== undefined && captured.parameters !== propertyParameters &&
        <p className="muted project-script-editor__feedback">The captured script used parameters · <code>{captured.parameters}</code></p>}
      <CodeBody label="Property JavaScript" body={body} setBody={setBody}
        parameters={propertyParameters} disabled={disabled || incompatible} error={error} />
      <div className="project-script-editor__actions">
        <button type="submit" disabled={!canApply}>Apply property script</button>
      </div>
    </form>
  );
}

export function ProjectScriptEditor({ bundle, screen, object, disabled, onEdit }: ScriptEditorProps) {
  const [event, setEvent] = useState("");
  const [property, setProperty] = useState("");
  const programs = bundle.scriptCatalog.screens.get(screen.sourcePath);
  const tags = useMemo(() => projectBindingTags(bundle, screen.sourcePath).filter(writableTag), [bundle, screen.sourcePath]);
  const screens = useMemo(() => knownScreens(bundle, screen), [bundle, screen]);
  const globals = useMemo(() => {
    const device = deviceScope(screen.sourcePath, "screens");
    return new Map([...bundle.scriptCatalog.globals].filter(([, module]) =>
      deviceScope(module.path.replace(/^source\//iu, ""), "scripts") === device));
  }, [bundle, screen.sourcePath]);
  const description = getItemDescription(object.node.objectType);
  const events = description?.group === "base" ? (description.events ?? []).map(({ name }) => name) : [];
  const activeEvent = events.includes(event) ? event : events.find((entry) => itemEventParameters(entry)) ?? events[0];
  const properties = (description?.properties ?? []).flatMap(({ vciPath }) =>
    vciPath.length === 1 && supportsPropertyScript(object.node.objectType, vciPath[0]!) ? [vciPath[0]!] : []);
  const activeProperty = properties.includes(property) ? property : properties[0];
  const existing = activeEvent ? capturedEvent(bundle, object, activeEvent, programs) : undefined;
  const dynamization = programs?.dynamizations.find((entry) =>
    entry.itemId === object.node.id && entry.propertyPath.length === 1 && entry.property === activeProperty);
  if (!activeEvent && !activeProperty) return null;
  const identity = [screen.sourcePath, object.target.layer, object.target.item];
  return (
    <details className="project-script-editor">
      <summary>Events and scripts</summary>
      {activeEvent && (
        <>
          <label className="project-script-editor__field">
            <span>Event</span>
            <select value={activeEvent} disabled={disabled} onChange={(change) => setEvent(change.currentTarget.value)}>
              {events.map((name) => <option value={name} key={name}>{name}</option>)}
            </select>
          </label>
          <EventForm key={JSON.stringify([...identity, activeEvent, existing?.name])} event={activeEvent}
            existing={existing} screens={screens} tags={tags} globals={globals} moduleSource={programs?.eventModule?.source ?? ""}
            object={object} onEdit={onEdit} disabled={disabled} />
        </>
      )}
      {activeProperty && (
        <>
          <label className="project-script-editor__field">
            <span>Script property</span>
            <select value={activeProperty} disabled={disabled} onChange={(change) => setProperty(change.currentTarget.value)}>
              {properties.map((name) => <option value={name} key={name}>{name}</option>)}
            </select>
          </label>
          <PropertyForm key={JSON.stringify([...identity, activeProperty, dynamization?.functionName])}
            object={object} property={activeProperty} existing={dynamization} onEdit={onEdit} disabled={disabled} />
        </>
      )}
    </details>
  );
}
