import { useEffect, useId, useState, type FormEvent } from "react";
import type { GlobalScriptOperation } from "../editor/globalScriptEdits";
import { inspectProjectGlobalScripts } from "../editor/projectContentEdits";
import { projectEntries, type ProjectChange, type ProjectSnapshot } from "../editor/projectFiles";
import { errorMessage } from "../errorMessage";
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

function CreateScript({ inventory, busy, onApply, onSelect }: {
  inventory: Inventory; busy: boolean; onApply: Apply; onSelect: SelectScript;
}) {
  const directoriesId = useId();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const directory = formText(data, "directory").trim();
    const name = formText(data, "name").trim();
    const source = formText(data, "source");
    onApply({ op: "createGlobalScript", directory, name, source }, (notices) =>
      onSelect(`${directory}/${name}.hmi.yml`, notices));
  }
  return (
    <form className="project-global-scripts__form" onSubmit={submit}>
      <label>Script name <input name="name" disabled={busy} required /></label>
      <label>Project directory <input name="directory" list={directoriesId} disabled={busy}
        defaultValue={inventory.defaultDirectory} placeholder="source/Device/Scripts" required /></label>
      <datalist id={directoriesId}>
        {inventory.directories.map((directory) => <option key={directory} value={directory} />)}
      </datalist>
      <label>JavaScript module <textarea name="source" className="project-global-scripts__source" spellCheck={false}
        rows={14} disabled={busy} /></label>
      <button type="submit" disabled={busy}>Create script</button>
    </form>
  );
}

function EditScript({ script, busy, onApply, onSelect }: {
  script: Script; busy: boolean; onApply: Apply; onSelect: SelectScript;
}) {
  const [source, setSource] = useState(script.source);
  function saveSource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onApply({ op: "setGlobalScript", path: script.path, source }, (notices) => onSelect(script.path, notices));
  }
  function renameFunction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const from = formText(data, "from");
    const to = formText(data, "to").trim();
    onApply({ op: "renameGlobalFunction", path: script.path, from, to }, (notices) => onSelect(script.path, notices));
  }
  function renameScript(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = formText(data, "name").trim();
    const renamed = script.path.slice(0, script.path.lastIndexOf("/") + 1) + name + ".hmi.yml";
    onApply({ op: "renameGlobalScript", path: script.path, name }, (notices) => onSelect(renamed, notices));
  }
  function deleteScript() {
    if (!window.confirm(`Delete the local script ${script.name}?`)) return;
    onApply({ op: "deleteGlobalScript", path: script.path }, (notices) => onSelect("", notices));
  }
  const draft = source !== script.source;
  return (
    <div className="project-global-scripts__form">
      <form className="project-global-scripts__form" onSubmit={saveSource}>
        <label>JavaScript module <textarea className="project-global-scripts__source" spellCheck={false}
          rows={18} disabled={busy} value={source} onChange={(event) => setSource(event.currentTarget.value)} /></label>
        <button type="submit" disabled={busy || !draft}>Apply script</button>
      </form>
      {script.functions.length > 0 && (
        <form className="project-actions" onSubmit={renameFunction}>
          <label>Function <select name="from" disabled={busy || draft}>
            {script.functions.map((name) => <option key={name}>{name}</option>)}
          </select></label>
          <label>New function name <input name="to" disabled={busy || draft} required /></label>
          <button type="submit" disabled={busy || draft}>Rename function</button>
        </form>
      )}
      {!script.original && (
        <form className="project-actions" onSubmit={renameScript}>
          <label>New script name <input name="name" disabled={busy || draft} required /></label>
          <button type="submit" disabled={busy || draft}>Rename script</button>
          <button type="button" disabled={busy || draft} onClick={deleteScript}>Delete script</button>
        </form>
      )}
    </div>
  );
}

export function ProjectGlobalScripts({ snapshot, changes, busy, onApply }: {
  snapshot: ProjectSnapshot; changes: readonly ProjectChange[]; busy: boolean; onApply: Apply;
}) {
  const [selected, setSelected] = useState("");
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
  const script = inventory?.scripts.find(({ path }) => path === selected);
  function select(path: string, messages: readonly ScriptNotice[] = []) {
    setSelected(path);
    setNotices(messages);
  }
  return (
    <section className="project-global-scripts" aria-labelledby="project-global-scripts-heading">
      <h3 id="project-global-scripts-heading">Global scripts</h3>
      {current && "error" in current ? <p className="alert" role="alert">{current.error}</p> : inventory ? (
        <>
          <label className="project-global-scripts__picker">Script <select value={script?.path ?? ""} disabled={busy}
            onChange={(event) => select(event.currentTarget.value)}>
            <option value="">New global script</option>
            {inventory.scripts.map(({ path }) => <option key={path} value={path}>{path.slice("source/".length)}</option>)}
          </select></label>
          {script ? <EditScript key={JSON.stringify([script.path, script.source])} script={script} busy={busy}
            onApply={onApply} onSelect={select} /> : <CreateScript inventory={inventory} busy={busy}
            onApply={onApply} onSelect={select} />}
        </>
      ) : <p role="status">Loading global scripts…</p>}
      {notices.length > 0 && (
        <section aria-label="Script edit warnings" role="status">
          <ul>{notices.map(({ message, path }, index) => <li key={index}>{path ? `${path} — ${message}` : message}</li>)}</ul>
        </section>
      )}
    </section>
  );
}
