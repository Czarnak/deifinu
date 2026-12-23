import { useMemo, useState, type ReactNode } from "react";
import type { OpenedBundle } from "../bundle";
import type { EventAction } from "../editor/objectEditOperations";
import { compatibleEventExports, eventActionBody, proposeEventScriptImport, type ReadyEventAction } from "../editor/objectEvents";
import { findProjectBindingTag, projectBindingTags, type ProjectBindingTag } from "../editor/projectBindingInventory";
import type { ScreenView } from "../generated/types";
import { integerWidth, isRealType, isTextType, scalarType } from "../render/bindings/scalarValues";
import { deviceScope } from "../render/bindings/tagValues";
import { numberValue } from "../render/normalize/values";
import { useLanguage } from "../scriptEditing/LanguageTools";
import { useEventModules } from "../scriptEditing/projectFacts";
import { useScriptDraft, type LocalTarget } from "../scriptEditing/drafts";
import { localScript, resolveLocalScript, scriptBindings, type LocalScript } from "../scriptEditing/localScriptSeed";
import { ScriptCode } from "../scriptEditing/ScriptCode";
import type { EditorObject } from "./ProjectObjectTools";
import "./projectScriptEditor.css";

type EventMode = EventAction["kind"];
type DraftControls = ReturnType<typeof useScriptDraft>;
interface ScriptEditorProps {
  bundle: OpenedBundle;
  screen: ScreenView;
  object: EditorObject;
  disabled: boolean;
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

function EventImports({ bundle, script, controls, disabled }: {
  bundle: OpenedBundle; script: LocalScript; controls: DraftControls; disabled: boolean;
}) {
  const { draft: { imports, text }, change } = controls;
  const modules = useEventModules(bundle, script.target.sourcePath);
  const [unverified, setUnverified] = useState<string>();

  function addImport(name: string) {
    if (!modules.includes(name) || imports.some(({ module }) => module === name)) return;
    const entry = proposeEventScriptImport(name, script.seed.fallbackSource ?? "", text, imports, script.target.binding,
      script.seed.eventParameters);
    if (!entry) {
      setUnverified(text);
      return;
    }
    setUnverified(undefined);
    change({ imports: [...imports, entry] });
  }

  if (!modules.length && !imports.length) return null;
  return (
    <div className="project-script-editor__imports">
      {unverified === text && <p role="status">Complete the script before selecting an import. Its alias could not be verified.</p>}
      {modules.length > 0 && (
        <label className="project-script-editor__field">
          <span>Import global script</span>
          <select value="" disabled={disabled} onChange={(change) => addImport(change.currentTarget.value)}>
            <option value="">Select a script module</option>
            {modules.filter((name) => !imports.some(({ module }) => module === name)).map((name) =>
              <option value={name} key={name}>{name}</option>)}
          </select>
        </label>
      )}
      {imports.length > 0 && (
        <ul aria-label="Selected global script imports">
          {imports.map(({ module, alias }) => (
            <li key={module}>
              <span><code>{alias}</code> from {module}</span>
              <button type="button" className="btn-ghost" disabled={disabled} aria-label={`Remove ${module} import`}
                onClick={() => change({ imports: imports.filter((entry) => entry.module !== module) })}>Remove</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function expectedResult(target: LocalTarget) {
  if (target.kind === "event") return "Asynchronous · No return value required";
  const result = target.binding === "Visible" ? "Boolean" : target.binding === "BackColor" ? "color" : "text";
  return `Synchronous · Return ${result}`;
}

function ScriptBody({ bundle, script, controls, disabled, onCollapse, children }: {
  bundle: OpenedBundle; script: LocalScript; controls: DraftControls; disabled: boolean;
  onCollapse: (() => void) | undefined; children: ReactNode;
}) {
  const { draft, change, apply, expand, expanded, save } = controls;
  const { target, parameters, capturedParameters, seed } = script;
  const event = target.kind === "event";
  const label = event ? "Event JavaScript" : "Property JavaScript";
  const language = useLanguage(draft, (!expanded || Boolean(onCollapse)) && !seed.readOnly);
  const canApply = !disabled && !draft.conflict && Boolean(parameters && draft.text.trim() && !language.blocked &&
    (draft.dirty || script.action));

  function submit() {
    if (canApply) apply();
  }

  return (
    <>
      {!onCollapse && (
        <div className="project-script-editor__heading">
          <strong>{label}</strong>
          <button type="button" className="btn-secondary" aria-label={`Expand ${target.kind} script`}
            aria-haspopup="dialog" onClick={expand}>Expand</button>
        </div>
      )}
      <p className="project-script-editor__signature language-signature">
        <code>{language.signature ?? "(" + (parameters ?? capturedParameters ?? "unknown") + ")"}</code>
        <span>{expectedResult(target)}</span>
      </p>
      {parameters && capturedParameters !== undefined && capturedParameters !== parameters && (
        <p className="muted project-script-editor__feedback">Captured parameters · <code>{capturedParameters}</code></p>
      )}
      {(!expanded || onCollapse) && (
        <div className="project-script-editor__code">
          <ScriptCode session={draft.history} value={draft.text} label={label} assistance={language.assistance}
            readOnly={seed.readOnly} autoFocus={Boolean(onCollapse)}
            onChange={(text) => change({ text })} onApply={submit} onSave={save} {...(onCollapse && { onEscape: onCollapse })} />
        </div>
      )}
      {language.tools}
      {event && (parameters || draft.imports.length > 0) && (
        <EventImports bundle={bundle} script={script} controls={controls} disabled={disabled} />
      )}
      <div className="project-script-editor__actions">
        {children}
        <button type="button" disabled={!canApply} title="Ctrl + Enter" onClick={submit}>
          {event ? "Apply event" : "Apply property script"}
        </button>
      </div>
    </>
  );
}

function LocalEditor({ bundle, screen, script, onCollapse }: {
  bundle: OpenedBundle; screen: ScreenView; script: LocalScript; onCollapse?: () => void;
}) {
  const { target, seed, action: existing } = script;
  const controls = useScriptDraft(seed);
  const { draft, busy, change, apply, discard, reconcile } = controls;
  const disabled = busy || seed.readOnly;
  const event = target.kind === "event";
  const [mode, setMode] = useState<EventMode>(() =>
    onCollapse || draft.dirty || seed.readOnly ? "script" : existing?.kind ?? "script");
  const [screenName, setScreenName] = useState(existing?.kind === "changeScreen" ? existing.screen : "");
  const [tagName, setTagName] = useState(existing?.kind === "setTag" ? existing.tag : "");
  const [value, setValue] = useState(existing?.kind === "setTag" ? String(existing.value) : "");
  const [functionName, setFunctionName] = useState("");
  const exports = useMemo(() => mode === "existing" && script.parameters && seed.fallbackSource
    ? compatibleEventExports(seed.fallbackSource, script.parameters) : [], [mode, script.parameters, seed.fallbackSource]);
  const tags = useMemo(() => mode === "setTag" ? projectBindingTags(bundle, screen.sourcePath).filter(writableTag) : [],
    [mode, bundle, screen.sourcePath]);
  const screens = useMemo(() => mode === "changeScreen" ? knownScreens(bundle, screen) : [], [mode, bundle, screen]);
  const selectedTag = findProjectBindingTag(tags, tagName);
  const tagValue = selectedTag ? readyTagValue(selectedTag, value) : undefined;
  const ready: ReadyEventAction | undefined = mode === "changeScreen" && screens.includes(screenName)
    ? { kind: "changeScreen", screen: screenName }
    : mode === "setTag" && selectedTag && tagValue !== undefined ? { kind: "setTag", tag: selectedTag.name, value: tagValue } : undefined;
  const bool = selectedTag && scalarType(selectedTag.dataType) === "bool";
  const numeric = selectedTag && (integerWidth(selectedTag.dataType) !== undefined || isRealType(selectedTag.dataType));
  const replacement: EventAction | undefined = mode === "existing" && exports.includes(functionName) &&
    functionName !== script.name ? { kind: "existing", functionName } : ready;
  const canReplace = !disabled && !draft.conflict && replacement && JSON.stringify(replacement) !== JSON.stringify(existing);
  const scriptMode = mode === "script" || seed.readOnly;
  const showBody = scriptMode && Boolean(script.parameters !== undefined || seed.source || draft.dirty);

  function confirmReplacement(operation: string) {
    return !draft.dirty || window.confirm(`${operation} This discards the unapplied JavaScript and its pending imports.`);
  }

  function replace(action: EventAction | null) {
    if (disabled || draft.conflict || (action && !canReplace)) return;
    if (!confirmReplacement(action ? "Apply this action?" : "Remove this handler?")) return;
    apply({ op: "setEvent", item: target.item, layer: target.layer, event: target.binding, action });
  }

  function convert() {
    if (!ready || !confirmReplacement("Replace the JavaScript draft with this action?")) return;
    change({ text: eventActionBody(ready), imports: [] });
    setMode("script");
  }

  const actions = (
    <>
      {draft.error ? <span className="project-script-editor__feedback project-script-editor__error" role="alert">
        {draft.error}
      </span> : (draft.dirty || draft.message) && (
        <span className="project-script-editor__feedback" role="status">
          {draft.message || "Unapplied JavaScript"}
        </span>
      )}
      {event && script.name && !onCollapse && !seed.readOnly && (
        <button type="button" className="btn-ghost" disabled={busy || draft.conflict}
          onClick={() => replace(null)}>Remove handler</button>
      )}
      {draft.dirty && (
        <button type="button" className="btn-secondary" disabled={busy} onClick={discard}>Discard draft</button>
      )}
    </>
  );

  return (
    <section className={`project-script-editor__form${onCollapse ? " project-script-editor__expanded" : ""}`}
      aria-label={seed.label}>
      {script.name && <p className="muted project-script-editor__feedback">
        {event ? "Current handler" : "Current script"} · <code>{script.name}</code>
      </p>}
      {script.restriction && <p className="muted project-script-editor__feedback">{script.restriction}</p>}
      {event && !onCollapse && !seed.readOnly && (
        <label className="project-script-editor__field">
          <span>Action</span>
          <select value={mode} disabled={busy} onChange={(change) => setMode(change.currentTarget.value as EventMode)}>
            <option value="script">JavaScript</option>
            <option value="changeScreen">Change screen</option>
            <option value="setTag">Set tag</option>
            {seed.fallbackSource && <option value="existing">Link existing function</option>}
          </select>
        </label>
      )}
      {draft.conflict && (
        <div className="project-script-editor__conflict">
          <p role="alert">This binding changed. Compare the current source before applying.</p>
          <details>
            <summary>Current project source</summary>
            <pre>{seed.source || "No script body"}</pre>
          </details>
          <button type="button" className="btn-secondary" disabled={disabled} onClick={reconcile}>Keep my draft</button>
        </div>
      )}
      {showBody && (
        <ScriptBody bundle={bundle} script={script} controls={controls} disabled={disabled} onCollapse={onCollapse}>
          {actions}
        </ScriptBody>
      )}
      {!scriptMode && mode === "changeScreen" && (
        <label className="project-script-editor__field">
          <span>Destination screen</span>
          <select value={screens.includes(screenName) ? screenName : ""} required disabled={disabled}
            onChange={(change) => setScreenName(change.currentTarget.value)}>
            <option value="" disabled>{screens.length ? "Select a screen" : "No captured screens for this HMI device"}</option>
            {screens.map((name) => <option value={name} key={name}>{name}</option>)}
          </select>
        </label>
      )}
      {!scriptMode && mode === "existing" && (
        <label className="project-script-editor__field">
          <span>Existing function</span>
          <select value={exports.includes(functionName) ? functionName : ""} required disabled={disabled}
            onChange={(change) => setFunctionName(change.currentTarget.value)}>
            <option value="" disabled>{exports.length ? "Select a function" : "No function matches this signature"}</option>
            {exports.map((name) => <option value={name} key={name}>{name}</option>)}
          </select>
          <small>Required arguments · {script.parameters}</small>
        </label>
      )}
      {!scriptMode && mode === "setTag" && (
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
      {!showBody && (
        <div className="project-script-editor__actions">
          {actions}
          {!scriptMode && (
            <>
              {mode !== "existing" && <button type="button" disabled={disabled || !ready || draft.conflict} className="btn-secondary"
                onClick={convert}>Convert to JavaScript</button>}
              <button type="button" disabled={!canReplace} onClick={() => replacement && replace(replacement)}>Apply event</button>
            </>
          )}
        </div>
      )}
    </section>
  );
}

export function ExpandedScript({ bundle, target, onCollapse }: {
  bundle: OpenedBundle; target: LocalTarget; onCollapse: () => void;
}) {
  const current = useMemo(() => resolveLocalScript(bundle, target), [bundle, target]);
  return current ? <LocalEditor bundle={bundle} {...current} onCollapse={onCollapse} /> : null;
}

export function ProjectScriptEditor({ bundle, screen, object, disabled }: ScriptEditorProps) {
  const [event, setEvent] = useState("");
  const [property, setProperty] = useState("");
  const { events, properties, eventScript, propertyScript } = useMemo(() => {
    const { objectType, faceplateType, faceplate } = object.node;
    const { events, properties } = scriptBindings(objectType, bundle, faceplateType, faceplate);
    const activeEvent = events.includes(event) ? event : events.includes("Tapped") ? "Tapped" : events[0];
    const activeProperty = properties.includes(property) ? property : properties[0];
    return {
      events, properties,
      eventScript: activeEvent ? localScript(bundle, screen, object, "event", activeEvent) : undefined,
      propertyScript: activeProperty ? localScript(bundle, screen, object, "property", activeProperty) : undefined,
    };
  }, [bundle, event, object, property, screen]);
  if (!eventScript && !propertyScript) return (
    <p className="muted">{object.node.objectType === "HmiGroup"
      ? "Select an object inside the group to assign an event."
      : "This object has no supported events or property scripts."}</p>
  );
  return (
    <details className="project-script-editor" open>
      <summary>Events and scripts</summary>
      {eventScript && (
        <>
          <label className="project-script-editor__field">
            <span>Event</span>
            <select value={eventScript.target.binding} disabled={disabled} onChange={(change) => setEvent(change.currentTarget.value)}>
              {events.map((name) => <option value={name} key={name}>{name}</option>)}
            </select>
          </label>
          <LocalEditor key={JSON.stringify([eventScript.target.binding, eventScript.action])}
            bundle={bundle} screen={screen} script={eventScript} />
        </>
      )}
      {propertyScript && (
        <>
          <label className="project-script-editor__field">
            <span>Script property</span>
            <select value={propertyScript.target.binding} disabled={disabled} onChange={(change) => setProperty(change.currentTarget.value)}>
              {properties.map((name) => <option value={name} key={name}>{name}</option>)}
            </select>
          </label>
          <LocalEditor key={propertyScript.target.binding} bundle={bundle} screen={screen} script={propertyScript} />
        </>
      )}
    </details>
  );
}
