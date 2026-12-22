import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { BundleEntry } from "../bundle";
import { errorMessage } from "../errorMessage";
import {
  internalTagDataTypes, parseInternalTagPaste, readInternalTagTable, type InternalTagOperation,
} from "../editor/internalTagEdits";
import { projectContentSection } from "../editor/projectContentEdits";
import { projectEntries, type ProjectChange, type ProjectSnapshot } from "../editor/projectFiles";
import { projectManifestPath, projectMetadataPath, projectSourcePrefix } from "../editor/projectScreenLifecycle";
import type { Bundle } from "../generated/types";
import type { ResourceJump } from "../scriptEditing/resourceNavigation";
import "./projectInternalTags.css";

type Apply = (operation: InternalTagOperation, done: () => void) => void;
type Tag = ReturnType<typeof readInternalTagTable>["rows"][number];

function formText(data: FormData, key: string): string {
  const value = data.get(key);
  return typeof value === "string" ? value : "";
}

async function loadInventory(snapshot: ProjectSnapshot, changes: readonly ProjectChange[]) {
  const entries = new Map(projectEntries(snapshot, changes).map((entry) => [entry.path, entry]));
  const manifestFile = entries.get(projectManifestPath);
  const metadataFile = entries.get(projectMetadataPath);
  if (!manifestFile || !metadataFile) throw new Error("This editable project is missing its manifest or metadata.");
  const manifest = JSON.parse(await manifestFile.read()) as Bundle;
  const { baseline } = JSON.parse(await metadataFile.read()) as { baseline: { path: string }[] };
  const originalPaths = new Set(baseline.map(({ path }) => path));
  const paths = [...new Set([...(manifest.contents.resources ?? []), ...(manifest.contents.sources ?? [])])];
  const tablePaths = paths.filter((path) => projectContentSection(path, "hmi tags") && path.toLowerCase().endsWith(".hmi.yml")).sort();
  const roots = new Set<string>();
  for (const path of paths) {
    for (const section of ["screens", "scripts", "hmi tags"]) {
      const location = projectContentSection(path, section);
      if (location) roots.add(location.slice(0, location.lastIndexOf("/") + 1) + "HMI tags");
    }
  }
  const directories = [...new Set([...roots, ...tablePaths.map((path) => path.slice(0, path.lastIndexOf("/")))])].sort();
  const defaultDirectory = roots.size === 1 ? [...roots][0]! : roots.size === 0 ? "source/HMI tags" : "";
  return { entries, originalPaths, tablePaths, directories, defaultDirectory };
}

type Inventory = Awaited<ReturnType<typeof loadInventory>>;

function CreateTagTable({ inventory, busy, onApply, onSelect }: {
  inventory: Inventory; busy: boolean; onApply: Apply; onSelect: (path: string) => void;
}) {
  const directoryId = useId();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = formText(data, "name").trim();
    const directory = formText(data, "directory").trim();
    const path = `${directory}/${name}.hmi.yml`;
    onApply({ op: "createTagTable", path }, () => onSelect(path));
  }
  return (
    <form className="project-actions" onSubmit={submit}>
      <label>Table name <input name="name" disabled={busy} required /></label>
      <label>Project directory <input name="directory" list={directoryId} disabled={busy}
        defaultValue={inventory.defaultDirectory} placeholder="source/Device/HMI tags" required /></label>
      <datalist id={directoryId}>
        {inventory.directories.map((directory) => <option key={directory} value={directory} />)}
      </datalist>
      <button type="submit" disabled={busy}>Create table</button>
    </form>
  );
}

function TypeField({ disabled, current }: { disabled: boolean; current: string | undefined }) {
  return <select name="dataType" defaultValue={current ?? "Bool"} disabled={disabled}>
    {current && !internalTagDataTypes.includes(current) && <option value={current}>{current}</option>}
    {internalTagDataTypes.map((option) => <option key={option} value={option}>{option}</option>)}
  </select>;
}

function TagForm({ path, tag, busy, onApply, onClose }: {
  path: string; tag?: Tag; busy: boolean; onApply: Apply; onClose: () => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = tag?.name ?? formText(data, "name").trim();
    const dataType = formText(data, "dataType");
    const initialValue = formText(data, "initialValue").replace(/\r\n/gu, "\n");
    const comment = formText(data, "comment").replace(/\r\n/gu, "\n");
    const previousValue = tag?.initialValue?.replace(/\r\n|\r/gu, "\n") ?? "";
    const previousComment = tag?.comment?.replace(/\r\n|\r/gu, "\n") ?? "";
    onApply({ op: "upsertInternalTags", path, rows: [{ name,
      ...(tag?.dataType !== dataType && { dataType }),
      ...(initialValue !== previousValue && { initialValue: initialValue || null }),
      ...(comment !== previousComment && { comment: comment || null }),
    }] }, onClose);
  }
  return (
    <form className="project-actions" onSubmit={submit}>
      {!tag && <label>Tag name <input name="name" disabled={busy} required /></label>}
      <label>Data type <TypeField disabled={busy} current={tag?.dataType} /></label>
      <label>Initial value <textarea name="initialValue" rows={1} defaultValue={tag?.initialValue ?? ""} disabled={busy} /></label>
      <label>Comment <textarea name="comment" rows={1} defaultValue={tag?.comment ?? ""} disabled={busy} /></label>
      <button type="submit" disabled={busy}>{tag ? "Apply tag" : "Add tag"}</button>
      <button type="button" disabled={busy} onClick={onClose}>Cancel</button>
    </form>
  );
}

function PasteTags({ path, busy, onApply }: { path: string; busy: boolean; onApply: Apply }) {
  const help = useId();
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try {
      const rows = parseInternalTagPaste(text);
      setError("");
      onApply({ op: "upsertInternalTags", path, rows }, () => setText(""));
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }
  return (
    <details className="project-internal-tags__paste">
      <summary>Paste from Excel</summary>
      <form onSubmit={submit}>
        <p id={help}>Use Name, DataType, InitialValue and Comment columns. A header is optional. Blank cells leave existing values in place.</p>
        <label>Tag rows <textarea aria-describedby={help} value={text} rows={6} disabled={busy} spellCheck={false}
          onChange={(event) => { setText(event.currentTarget.value); setError(""); }} /></label>
        {error && <p className="alert" role="alert">{error}</p>}
        <button type="submit" disabled={busy || !text.trim()}>Apply pasted rows</button>
      </form>
    </details>
  );
}

async function readTable(entry: BundleEntry, baseline?: BundleEntry) {
  const table = readInternalTagTable(entry.path, await entry.read());
  const original = baseline ? readInternalTagTable(entry.path, await baseline.read()).rows : [];
  return { ...table, original: new Set(original.map(({ name }) => name.toLowerCase())) };
}

function EditTagTable({ path, inventory, busy, onApply, destination }: {
  path: string; inventory: Inventory; busy: boolean; onApply: Apply; destination?: ResourceJump | undefined;
}) {
  const [loaded, setLoaded] = useState<{ source: BundleEntry } &
    ({ table: Awaited<ReturnType<typeof readTable>> } | { error: string })>();
  const [action, setAction] = useState<{ kind: "edit" | "rename"; name: string } | { kind: "create" }>();
  const current = inventory.entries.get(path);
  const original = inventory.entries.get(`.editor/baseline/${path}`);
  const missing = inventory.originalPaths.has(path) && !original;
  const rowTarget = useRef<HTMLTableRowElement>(null);
  const focused = useRef<ResourceJump | undefined>(undefined);
  useEffect(() => {
    const row = rowTarget.current;
    if (busy || !row || !destination || destination === focused.current) return;
    focused.current = destination;
    // Let the existing reader decide which rows are editable.
    (row.querySelector("button") ?? row).focus();
  }, [busy, destination, loaded]);
  useEffect(() => {
    if (!current || missing) return;
    let active = true;
    void readTable(current, original).then((table) => {
      if (active) setLoaded({ source: current, table });
    }, (cause: unknown) => {
      if (active) setLoaded({ source: current, error: errorMessage(cause) });
    });
    return () => { active = false; };
  }, [current, original, missing]);

  function renameTag(event: FormEvent<HTMLFormElement>, tag: Tag) {
    event.preventDefault();
    const newName = formText(new FormData(event.currentTarget), "newName").trim();
    onApply({ op: "renameInternalTag", path, name: tag.name, newName }, () => setAction(undefined));
  }
  function deleteTag(tag: Tag) {
    if (window.confirm(`Delete the local tag ${tag.name}?`)) {
      onApply({ op: "deleteInternalTag", path, name: tag.name }, () => setAction(undefined));
    }
  }

  if (!current || missing) return <p role="alert" className="alert">The project is missing the selected table or its TIA baseline.</p>;
  if (!loaded || current !== loaded.source) return <p role="status">Loading tag table…</p>;
  if ("error" in loaded) return <p role="alert" className="alert">{loaded.error}</p>;
  const { table } = loaded;
  const tag = action && "name" in action ? table.rows.find((row) => row.name === action.name) : undefined;
  return (
    <div className="project-internal-tags__editor">
      <PasteTags path={path} busy={busy} onApply={onApply} />
      {action?.kind === "create" ? <TagForm path={path} busy={busy} onApply={onApply} onClose={() => setAction(undefined)} /> : (
        <button type="button" disabled={busy} onClick={() => setAction({ kind: "create" })}>Add tag</button>
      )}
      {tag && action?.kind === "edit" && (
        <section aria-label={`Edit ${tag.name}`}>
          <strong>{tag.name}</strong>
          <TagForm key={tag.name} path={path} tag={tag} busy={busy} onApply={onApply} onClose={() => setAction(undefined)} />
        </section>
      )}
      {tag && action?.kind === "rename" && (
        <form className="project-actions" onSubmit={(event) => renameTag(event, tag)}>
          <label>New name for {tag.name} <input name="newName" required disabled={busy} /></label>
          <button type="submit" disabled={busy}>Rename tag</button>
          <button type="button" disabled={busy} onClick={() => setAction(undefined)}>Cancel</button>
        </form>
      )}
      {table.rows.length ? (
        <div className="project-internal-tags__scroll">
          <table aria-label={`${table.name} tag table`}>
            <thead><tr><th scope="col">Name</th><th scope="col">Data type</th><th scope="col">Initial value</th>
              <th scope="col">Comment</th><th scope="col">Actions</th></tr></thead>
            <tbody>{table.rows.map((row) => (
              <tr key={row.name} tabIndex={-1}
                ref={destination?.panel === "tags" && destination.tag === row.name ? rowTarget : undefined}>
                <th scope="row">{row.name}</th><td>{row.dataType}</td><td>{row.initialValue}</td><td>{row.comment}</td>
                <td>{row.editable ? (
                  <div className="project-actions">
                    <button type="button" disabled={busy} aria-label={`Edit ${row.name}`}
                      onClick={() => setAction({ kind: "edit", name: row.name })}>Edit</button>
                    {!table.original.has(row.name.toLowerCase()) && <>
                      <button type="button" disabled={busy} aria-label={`Rename ${row.name}`}
                        onClick={() => setAction({ kind: "rename", name: row.name })}>Rename</button>
                      <button type="button" disabled={busy} aria-label={`Delete ${row.name}`}
                        onClick={() => deleteTag(row)}>Delete</button>
                    </>}
                  </div>
                ) : "Read-only"}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      ) : <p>No tags yet.</p>}
    </div>
  );
}

export function ProjectInternalTags({ snapshot, changes, busy, onApply, resourceJump }: {
  snapshot: ProjectSnapshot; changes: readonly ProjectChange[]; busy: boolean; onApply: Apply;
  resourceJump?: ResourceJump | undefined;
}) {
  const heading = useId();
  const [lastJump, setLastJump] = useState(resourceJump);
  const [manual, setSelected] = useState<string>();
  if (lastJump !== resourceJump) {
    setLastJump(resourceJump);
    setSelected(undefined);
  }
  const destination = manual === undefined && resourceJump?.panel === "tags" ? resourceJump : undefined;
  const selected = manual ?? destination?.tablePath ?? "";
  const [loaded, setLoaded] = useState<{ snapshot: ProjectSnapshot; changes: readonly ProjectChange[] } &
    ({ inventory: Inventory } | { error: string })>();
  useEffect(() => {
    let active = true;
    void loadInventory(snapshot, changes).then((inventory) => {
      if (active) setLoaded({ snapshot, changes, inventory });
    }, (cause: unknown) => {
      if (active) setLoaded({ snapshot, changes, error: errorMessage(cause) });
    });
    return () => { active = false; };
  }, [snapshot, changes]);
  const current = loaded?.snapshot === snapshot && loaded.changes === changes ? loaded : undefined;
  const inventory = current && "inventory" in current ? current.inventory : undefined;
  const table = inventory?.tablePaths.includes(selected) ? selected : "";
  return (
    <section className="project-internal-tags" aria-labelledby={heading}>
      <h3 id={heading}>Internal tags</h3>
      {current && "error" in current ? <p role="alert" className="alert">{current.error}</p> : inventory ? (
        <>
          <label className="project-internal-tags__picker">Tag table <select value={table} disabled={busy}
            onChange={(event) => setSelected(event.currentTarget.value)}>
            <option value="">New tag table</option>
            {inventory.tablePaths.map((path) => <option key={path} value={path}>{path.slice(projectSourcePrefix.length)}</option>)}
          </select></label>
          {table ? <EditTagTable key={table} path={table} inventory={inventory} busy={busy} onApply={onApply}
            destination={destination} /> : (
            <CreateTagTable inventory={inventory} busy={busy} onApply={onApply} onSelect={setSelected} />
          )}
        </>
      ) : <p role="status">Loading internal tags…</p>}
    </section>
  );
}
