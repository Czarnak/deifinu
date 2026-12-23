import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { OpenedBundle } from "../bundle";
import { ExpandedScript } from "../components/ProjectScriptEditor";
import { useScripts, useWorkspace, type ScriptDraft } from "./drafts";
import { localScriptSeed } from "./localScriptSeed";
import "./scriptDialogs.css";

function Modal({ title, children, onDismiss, expanded = false }: {
  title: string; children: ReactNode; onDismiss: () => void; expanded?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog aria-label={title} className={expanded ? "script-dialog script-dialog--expanded" : "script-dialog"}
      ref={ref} onCancel={event => { event.preventDefault(); onDismiss(); }}>
      <header>
        <h3>{title}</h3>
        <button type="button" className="btn-secondary" onClick={onDismiss}>{expanded ? "Collapse" : "Return to editing"}</button>
      </header>
      {children}
    </dialog>
  );
}

export function ScriptExpansion({ bundle, onCollapse, status, error }: {
  bundle: OpenedBundle; onCollapse: () => void; status: string; error: string;
}) {
  const { expanded, book, busy, discard } = useWorkspace();
  const draft = book.get(expanded);
  const target = draft?.target;
  if (!draft || !target || target.kind === "new" || target.kind === "global") return null;
  const seed = localScriptSeed(bundle, target);
  return (
    <Modal title={draft.label} expanded onDismiss={onCollapse}>
      {seed ? <ExpandedScript key={draft.id} bundle={bundle} target={target} onCollapse={onCollapse} /> : <>
        <p role="alert">This binding is no longer available. Copy the text before discarding it.</p>
        <textarea readOnly aria-label="Unapplied script" value={draft.text} />
        {draft.imports.map(i => <code key={i.alias}>{i.module} as {i.alias}</code>)}
        {draft.dirty && <button type="button" disabled={busy} onClick={() => {
          discard(draft);
          if (!book.get(draft.id)?.dirty) onCollapse();
        }}>Discard draft</button>}
      </>}
      {error && error !== draft.error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
    </Modal>
  );
}

export type Destination = "save" | "zip" | "close" | "back" | "list";
const actions = { save: "save", zip: "download ZIP", close: "close", back: "close", list: "" };
const headings = {
  save: "Save project", zip: "Download project ZIP", close: "Close project", back: "Back to viewer", list: "Script drafts",
};

export function ScriptResolution({ destination, onDismiss, onEdit, onContinue, applied, error, newProject }: {
  destination: Destination; onDismiss: () => void; onEdit: (draft: ScriptDraft) => void;
  onContinue: (action: "discard" | "apply") => void; applied: boolean; error: string; newProject: boolean;
}) {
  const { drafts, busy, apply, discard } = useScripts();
  const pending = drafts.filter(d => d.dirty);
  const list = destination === "list";
  const displayed = list ? [...pending, ...drafts.filter(d => !d.dirty && d.target.kind !== "new")] : pending;
  return (
    <Modal title={headings[destination]} onDismiss={onDismiss}>
      <p>Unapplied scripts are held in memory only. Closing the project or reloading loses them.</p>
      {newProject ? <p>This new project cannot be recovered after closing. Download and check the ZIP first.</p>
        : applied && <p>Project recovery covers applied changes only.</p>}
      {destination === "zip" && <p>Only applied changes go into the ZIP. Check your downloads before closing.</p>}
      {displayed.length > 0 && <ul aria-label="Project scripts">
        {displayed.map(d => (
          <li key={d.id}>
            <div>
              <strong>{d.label}</strong>
              <span className="muted">{d.conflict ? "Review source change" : d.dirty ? "Unapplied" : "No pending edits"}</span>
              {d.error && <span role="alert">{d.error}</span>}
            </div>
            <div className="project-actions">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => onEdit(d)}>Edit</button>
              {d.dirty && <>
                <button type="button" disabled={busy || d.conflict || d.readOnly} onClick={() => apply(d)}>Apply</button>
                <button type="button" className="btn-ghost" disabled={busy} onClick={() => discard(d)}>Discard</button>
              </>}
            </div>
          </li>
        ))}
      </ul>}
      {!displayed.length && <p role="status">No unapplied scripts.</p>}
      {error && !displayed.some(d => d.error === error) && <p role="alert">{error}</p>}
      {!list && <div className="project-actions">
        <button type="button" disabled={busy || pending.some(d => d.conflict || d.readOnly)} onClick={() => onContinue("apply")}>
          {pending.length ? "Apply all and " + actions[destination] : headings[destination]}
        </button>
        {pending.length > 0 && <button type="button" className="btn-danger" disabled={busy} onClick={() => onContinue("discard")}>
          Discard all and {actions[destination]}
        </button>}
      </div>}
    </Modal>
  );
}
