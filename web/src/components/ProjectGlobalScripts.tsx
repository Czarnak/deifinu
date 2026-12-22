import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { GlobalScriptOperation } from "../editor/globalScriptEdits";
import { inspectProjectGlobalScripts } from "../editor/projectContentEdits";
import { projectEntries, type ProjectChange, type ProjectSnapshot } from "../editor/projectFiles";
import { errorMessage } from "../errorMessage";
import { ScriptCode } from "../scriptEditing/ScriptCode";
import { useLanguage, useReports } from "../scriptEditing/LanguageTools";
import { useScriptDraft, useScripts, useWorkspace, type ScriptDraft, type ScriptSeed } from "../scriptEditing/drafts";
import { CodeIcon, PlusIcon } from "./Icons";
import "./projectGlobalScripts.css";

type Inventory = Awaited<ReturnType<typeof inspectProjectGlobalScripts>>;
type Script = Inventory["scripts"][number];
type ScriptNotice = { message: string; path?: string };
type Apply = (operation: GlobalScriptOperation, done: (notices: readonly ScriptNotice[]) => void) => void;
type SelectScript = (path: string, notices: readonly ScriptNotice[]) => void;

function formText(data: FormData, key: string): string {
  const value = data.get(key);
  return typeof value === "string" ? value : "";
}

function ModuleActions({ script, busy, guarded, onApply, onSelect }: {
  script: Script; busy: boolean; guarded: boolean; onApply: Apply; onSelect: SelectScript;
}) {
  function renameFunction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || guarded) return;
    const data = new FormData(event.currentTarget);
    const from = formText(data, "from");
    const to = formText(data, "to").trim();
    onApply({ op: "renameGlobalFunction", path: script.path, from, to }, (notices) => onSelect(script.path, notices));
  }
  function renameScript(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || guarded) return;
    const data = new FormData(event.currentTarget);
    const name = formText(data, "name").trim();
    const renamed = script.path.slice(0, script.path.lastIndexOf("/") + 1) + name + ".hmi.yml";
    onApply({ op: "renameGlobalScript", path: script.path, name }, (notices) => onSelect(renamed, notices));
  }
  function deleteScript() {
    if (busy || guarded || !window.confirm(`Delete the local script ${script.name}?`)) return;
    onApply({ op: "deleteGlobalScript", path: script.path }, (notices) => onSelect("", notices));
  }
  if (guarded) return <p className="muted">Apply or discard script drafts first. These actions can affect references in other scripts.</p>;
  return (
    <>
      {script.functions.length > 0 && (
        <form className="project-actions" onSubmit={renameFunction}>
          <label>Function <select name="from" disabled={busy}>
            {script.functions.map((name) => <option key={name}>{name}</option>)}
          </select></label>
          <label>New function name <input name="to" disabled={busy} required /></label>
          <button type="submit" disabled={busy}>Rename function</button>
        </form>
      )}
      {!script.original && (
        <form className="project-actions" onSubmit={renameScript}>
          <label>New script name <input name="name" disabled={busy} required /></label>
          <button type="submit" disabled={busy}>Rename script</button>
          <button type="button" className="btn-danger" disabled={busy} onClick={deleteScript}>Delete script</button>
        </form>
      )}
    </>
  );
}

interface ModuleEntry {
  key: string;
  name: string;
  directory: string;
  dirty: boolean;
  script?: Script;
  missing?: ScriptDraft;
}

function moduleEntries(inventory: Inventory, drafts: readonly ScriptDraft[], selected: string) {
  const entries = new Map<string, ModuleEntry>();
  for (const script of inventory.scripts) {
    const directory = script.path.slice(0, script.path.lastIndexOf("/"));
    entries.set(script.path, { key: script.path, name: script.name, directory, dirty: false, script });
  }
  for (const draft of drafts) {
    if (draft.target.kind === "global" && draft.dirty) {
      const key = draft.target.path;
      const entry = entries.get(key);
      if (entry) entry.dirty = true;
      else entries.set(key, { key, name: draft.name, directory: draft.directory, dirty: true, missing: draft });
    } else if (draft.target.kind === "new" && (draft.dirty || draft.revision > 0)) {
      const key = draft.target.key;
      entries.set(key, { key, name: draft.name, directory: draft.directory, dirty: draft.dirty });
    }
  }
  if (!entries.size || (selected.startsWith("new:") && !entries.has(selected))) {
    const key = selected.startsWith("new:") ? selected : "new:default";
    entries.set(key, { key, name: "", directory: inventory.defaultDirectory, dirty: false });
  }
  return [...entries.values()];
}

function moduleSeed(entry: ModuleEntry, inventory: Inventory): ScriptSeed {
  if (entry.missing) return { ...entry.missing, version: "\0missing", readOnly: true };
  if (!entry.script) return {
    target: { kind: "new", key: entry.key }, label: "New global script",
    name: "", directory: inventory.defaultDirectory, source: "", version: "", readOnly: false,
  };
  return {
    target: { kind: "global", path: entry.key },
    label: `${entry.directory.replace(/^source\//u, "")}/${entry.name}`,
    name: entry.name, directory: entry.directory,
    source: entry.script.source, version: entry.script.source, readOnly: false,
  };
}

function ModuleEditor({ entry, inventory, busy, guarded, onApply, onSelect }: {
  entry: ModuleEntry; inventory: Inventory; busy: boolean; guarded: boolean; onApply: Apply; onSelect: SelectScript;
}) {
  const { script, missing } = entry;
  const seed = moduleSeed(entry, inventory);
  const { draft, change, apply, discard, reconcile, save } = useScriptDraft(seed);
  const { book } = useWorkspace();
  const creating = seed.target.kind === "new";
  const directoriesId = useId();
  const metadata = useRef<HTMLFormElement>(null);
  const language = useLanguage(draft, !seed.readOnly);
  const canApply = !busy && !draft.conflict && !seed.readOnly && !language.blocked && (creating || draft.dirty);
  function submit() {
    if (!canApply || (creating && !metadata.current?.reportValidity())) return;
    apply();
  }
  return (
    <div className="project-global-scripts__editor">
      {creating ? (
        <form ref={metadata} className="project-global-scripts__metadata" onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}>
          <label>Script name
            <input name="name" disabled={busy} required value={draft.name} autoFocus
              onChange={(event) => change({ name: event.currentTarget.value })} />
          </label>
          <label>Project directory
            <input name="directory" list={directoriesId} disabled={busy} required value={draft.directory}
              placeholder="source/Device/Scripts" onChange={(event) => change({ directory: event.currentTarget.value })} />
          </label>
          <datalist id={directoriesId}>
            {inventory.directories.map((directory) => <option key={directory} value={directory} />)}
          </datalist>
        </form>
      ) : (
        <div className="project-global-scripts__header">
          <code>{script?.scriptPath ?? entry.key}</code>
          {script && (script.functions.length > 0 || !script.original) && (
            <details>
              <summary>Module actions</summary>
              <ModuleActions script={script} busy={busy} guarded={guarded} onApply={onApply} onSelect={onSelect} />
            </details>
          )}
        </div>
      )}
      {missing ? (
        <p className="project-global-scripts__conflict" role="alert">
          This module is no longer available. Copy the draft before discarding it.
        </p>
      ) : draft.conflict && (
        <details className="project-global-scripts__conflict">
          <summary>The module changed. Review the current project source before applying.</summary>
          <pre tabIndex={0}>{seed.source}</pre>
          <button type="button" className="btn-secondary" disabled={busy} onClick={reconcile}>Keep my draft</button>
        </details>
      )}
      <ScriptCode session={draft.history} value={draft.text} label="JavaScript module" assistance={language.assistance}
        onChange={(text) => change({ text })} onApply={submit} onSave={save}
        readOnly={seed.readOnly} autoFocus={!creating} />
      {language.tools}
      <div className="project-global-scripts__footer">
        {draft.error ? <span role="alert">{draft.error}</span> : (
          <span role="status">{draft.message || (draft.dirty ? "Unapplied changes" : creating ? "New module" : "No changes")}</span>
        )}
        {(draft.dirty || (creating && draft.revision > 0)) && (
          <button type="button" disabled={busy} className="btn-secondary" onClick={() => {
            discard();
            if (missing && !book.get(draft.id)?.dirty) onSelect("", []);
          }}>Discard draft</button>
        )}
        <button type="button" disabled={!canApply} onClick={submit} title="Ctrl + Enter">
          {creating ? "Create script" : "Apply script"}
        </button>
      </div>
    </div>
  );
}

function Modules({ inventory, busy, onApply, onSelect }: {
  inventory: Inventory; busy: boolean; onApply: Apply; onSelect: SelectScript;
}) {
  const { selected, select, drafts } = useScripts();
  const reports = useReports();
  const [query, setQuery] = useState("");
  const activeButton = useRef<HTMLButtonElement>(null);
  const entries = moduleEntries(inventory, drafts, selected);
  const active = selected ? entries.find(({ key }) => key === selected) : entries[0];
  const pending = entries.filter(({ dirty }) => dirty).length;
  const filter = query.trim().toLowerCase();
  const visible = entries.filter(({ name, directory }) => `${directory}/${name}`.toLowerCase().includes(filter));
  useEffect(() => {
    if (active && active.key !== selected) select(active.key);
  }, [active, selected, select]);
  useEffect(() => {
    const options = { block: "nearest", inline: "nearest", container: "nearest" } as const;
    activeButton.current?.scrollIntoView?.(options);
  }, [active?.key]);

  return (
    <>
      <nav className="project-global-scripts__modules" aria-label="Global script modules">
        <h3>Global scripts</h3>
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => {
          setQuery("");
          const blank = drafts.find((draft) => draft.target.kind === "new" && draft.revision === 0);
          onSelect(blank?.id ?? `new:${crypto.randomUUID()}`, []);
        }}><PlusIcon size={15} /> New module</button>
        <input type="search" aria-label="Filter modules" placeholder="Filter modules" value={query}
          onChange={(event) => setQuery(event.currentTarget.value)} />
        <ul>
          {visible.map(({ key, name, directory, dirty }, index) => {
            const title = name.trim() || `Untitled module ${index + 1}`;
            const errors = reports.get(key)?.problems.filter(p => p.severity === "error").length;
            const folder = directory.replace(/^source\//u, "");
            return (
              <li key={key}>
                <button type="button" className="btn-ghost" aria-current={active?.key === key || undefined}
                  ref={active?.key === key ? activeButton : undefined}
                  aria-label={`${title}, ${folder || "Select a directory"}${dirty ? ", unapplied changes" : ""}${errors ? ", " + errors + " errors" : ""}`}
                  title={`${folder}/${title}`} disabled={busy} onClick={() => onSelect(key, [])}>
                  <CodeIcon size={16} />
                  <span>{title}<small><span className="module-separator">, </span>{folder || "Select a directory"}</small>
                    {Boolean(errors) && <span className="language-count">{errors} {errors === 1 ? "error" : "errors"}</span>}
                  </span>
                  {dirty && <span className="project-global-scripts__dot" aria-hidden="true" />}
                </button>
              </li>
            );
          })}
          {!visible.length && <li className="muted">No matching modules</li>}
        </ul>
        <span className="muted">{pending ? `${pending} ${pending === 1 ? "module" : "modules"} with unapplied changes`
          : `${entries.length} ${entries.length === 1 ? "module" : "modules"}`}</span>
      </nav>
      {active ? <ModuleEditor key={active.key} entry={active} inventory={inventory} busy={busy}
        guarded={drafts.some(({ dirty }) => dirty)} onApply={onApply} onSelect={onSelect} /> :
        <p role="status">This module is no longer available for editing. Choose a module to continue.</p>}
    </>
  );
}

export function ProjectGlobalScripts({ snapshot, changes, busy, onApply }: {
  snapshot: ProjectSnapshot; changes: readonly ProjectChange[]; busy: boolean; onApply: Apply;
}) {
  const { select } = useWorkspace();
  const [notices, setNotices] = useState<readonly ScriptNotice[]>([]);
  const [loaded, setLoaded] = useState<{
    snapshot: ProjectSnapshot; changes: readonly ProjectChange[];
  } & ({ inventory: Inventory } | { error: string })>();
  useEffect(() => {
    let active = true;
    void inspectProjectGlobalScripts(projectEntries(snapshot, changes)).then((inventory) => {
      if (active) setLoaded({ snapshot, changes, inventory });
    }, (cause: unknown) => {
      if (active) setLoaded({ snapshot, changes, error: errorMessage(cause) });
    });
    return () => { active = false; };
  }, [snapshot, changes]);
  const current = loaded?.snapshot === snapshot && loaded.changes === changes ? loaded : undefined;
  const inventory = current && "inventory" in current ? current.inventory : undefined;
  return (
    <section className="project-global-scripts" aria-label="Global scripts">
      {current && "error" in current ? <p className="alert" role="alert">{current.error}</p> : inventory ? (
        <Modules inventory={inventory} busy={busy} onApply={onApply}
          onSelect={(key, warnings) => { setNotices(warnings); select(key); }} />
      ) : <p role="status">Loading global scripts…</p>}
      {Boolean(inventory?.unavailable.length) && <p role="status">
        Cannot read {inventory?.unavailable.length} retained files. Those modules are unavailable for editing.
      </p>}
      {notices.length > 0 && (
        <section aria-label="Script edit warnings" role="status">
          <ul>{notices.map(({ message, path }, index) => <li key={index}>{path ? `${path} — ${message}` : message}</li>)}</ul>
        </section>
      )}
    </section>
  );
}
