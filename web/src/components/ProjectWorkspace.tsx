import { useRef, useState, type FormEvent } from "react";
import { entriesFromFileList, readBundle } from "../bundle";
import { entriesFromArchive } from "../bundle/fromArchive";
import { createNativeProject, pickNativeProject } from "../editor/nativeProject";
import {
  projectEntries, projectRecoveryState, projectVersions, type ProjectChange, type ProjectSnapshot,
} from "../editor/projectFiles";
import {
  clearProjectRecovery, readProjectRecovery, writeProjectRecovery, type StoredProjectRecovery,
} from "../editor/projectRecovery";
import {
  browserProjectFromEntries, canPickBrowserProject, createBrowserProject, downloadProjectZip, pickBrowserProject,
} from "../editor/projectStorage";
import { errorMessage } from "../errorMessage";
import type { BundleState } from "../store";
import type { HostTransport } from "../transport";
import { BundleView } from "./BundleView";
import "./projectWorkspace.css";

interface OpenProject {
  snapshot: ProjectSnapshot;
  changes: readonly ProjectChange[];
  draftId: string | null;
  preview: BundleState;
  recovery: { state: "available" | "conflict"; draft: StoredProjectRecovery } | null;
}

async function preview(snapshot: ProjectSnapshot, changes?: readonly ProjectChange[]): Promise<BundleState> {
  const result = await readBundle(projectEntries(snapshot, changes));
  return result.ok ? { status: "ready", bundle: result.bundle } : { status: "error", errors: result.errors };
}

export function ProjectWorkspace({ transport, onBack }: { transport: HostTransport; onBack: () => void }) {
  const desktop = transport.mode === "desktop";
  const folderInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  const [project, setProject] = useState<OpenProject | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  function run(action: () => Promise<void>): void {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    setMessage("");
    setError("");
    void action().catch((cause: unknown) => setError(errorMessage(cause))).finally(() => {
      active.current = false;
      setBusy(false);
    });
  }

  function open(choose: () => Promise<ProjectSnapshot | null>): void {
    run(async () => {
      const snapshot = await choose();
      if (!snapshot) return;
      const rendered = await preview(snapshot);
      const opened = { snapshot, changes: [], draftId: null, preview: rendered, recovery: null };
      setProject(opened);
      const draft = await readProjectRecovery(snapshot.recoveryKey);
      if (!draft) return;
      const state = await projectRecoveryState(snapshot, draft);
      if (state === "saved") await clearProjectRecovery(snapshot.recoveryKey, draft.id);
      else setProject({ ...opened, recovery: { state, draft } });
    });
  }

  function newBrowserProject(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get("name");
    if (typeof name === "string") open(() => createBrowserProject(name));
  }

  function setProjectName(event: FormEvent<HTMLFormElement>, current: OpenProject): void {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get("name");
    const name = typeof value === "string" ? value.trim() : "";
    if (!name || current.preview.status !== "ready" || name === current.preview.bundle.manifest.name) return;
    run(async () => {
      const entries = projectEntries(current.snapshot, current.changes);
      const manifestFile = entries.find(({ path }) => path === "bundle.json");
      if (!manifestFile) throw new Error("The project manifest is missing.");
      const manifest = JSON.parse(await manifestFile.read()) as Record<string, unknown>;
      const bytes = new TextEncoder().encode(JSON.stringify({ ...manifest, name }, null, 2) + "\n");
      const changes = [...current.changes.filter(({ path }) => path !== "bundle.json"), { path: "bundle.json", bytes }];
      const rendered = await preview(current.snapshot, changes);
      if (rendered.status === "error") throw new Error(rendered.errors.join("\n"));
      const draft = await writeProjectRecovery(current.snapshot.recoveryKey, {
        versions: projectVersions(current.snapshot), changes,
      }, current.draftId);
      setProject({ ...current, changes, draftId: draft.id, preview: rendered });
      setMessage("Project name updated. Save the project to keep the change.");
    });
  }

  function restoreDraft(current: OpenProject): void {
    if (current.recovery?.state !== "available") return;
    const { changes, id } = current.recovery.draft;
    run(async () => {
      const rendered = await preview(current.snapshot, changes);
      if (rendered.status === "error") throw new Error(rendered.errors.join("\n"));
      setProject({ ...current, changes, draftId: id, preview: rendered, recovery: null });
      setMessage("Draft recovered.");
    });
  }

  function discardDraft(current: OpenProject): void {
    const draftId = current.recovery?.draft.id;
    if (!draftId) return;
    if (!window.confirm("Discard the recovery copy?")) return;
    run(async () => {
      await clearProjectRecovery(current.snapshot.recoveryKey, draftId);
      setProject({ ...current, recovery: null });
    });
  }

  function save(current: OpenProject): void {
    run(async () => {
      const snapshot = await current.snapshot.save?.(current.changes);
      if (!snapshot) return;
      const rendered = await preview(snapshot);
      setProject({ snapshot, changes: [], draftId: null, preview: rendered, recovery: null });
      setMessage("Project saved.");
      if (current.draftId) await clearProjectRecovery(snapshot.recoveryKey, current.draftId);
    });
  }

  function closeProject(action: () => void): void {
    if (project?.changes.length && !window.confirm("Close this project with unsaved changes? The recovery copy will be kept.")) return;
    setMessage("");
    setError("");
    action();
  }

  const projectName = project?.preview.status === "ready" ? project.preview.bundle.manifest.name : project?.snapshot.name;

  return (
    <section aria-labelledby="editor-heading" className="project-workspace">
      <div className="project-actions">
        <h2 id="editor-heading">Screen editor</h2>
        <button type="button" disabled={busy} onClick={() => closeProject(onBack)}>Back to viewer</button>
      </div>
      {project ? (
        <>
          <div className="project-actions" aria-label="Project actions">
            <strong>{projectName}</strong>
            {project.snapshot.save && (
              <button type="button" disabled={busy || Boolean(project.recovery)} onClick={() => save(project)}>Save project</button>
            )}
            {!desktop && (
              <button type="button" disabled={busy} onClick={() => run(() => downloadProjectZip({
                ...project.snapshot,
                name: projectName ?? project.snapshot.name,
              }, project.changes))}>Download project ZIP</button>
            )}
            <button type="button" disabled={busy} onClick={() => closeProject(() => setProject(null))}>Close project</button>
          </div>
          {project.preview.status === "ready" && !project.recovery && (
            <form key={projectName} className="project-actions" onSubmit={(event) => setProjectName(event, project)}>
              <label>Project name <input name="name" required maxLength={100} defaultValue={projectName} /></label>
              <button type="submit" disabled={busy}>Apply name</button>
            </form>
          )}
          {project.recovery && (
            <div className="project-recovery">
              <p>{project.recovery.state === "available"
                ? "This project has a recovery copy."
                : "This project changed after the recovery copy was made. Open the original project revision to restore the draft."}</p>
              <div className="project-actions">
                {project.recovery.state === "available" && (
                  <button type="button" disabled={busy} onClick={() => restoreDraft(project)}>Restore draft</button>
                )}
                <button type="button" disabled={busy} onClick={() => discardDraft(project)}>Discard draft</button>
              </div>
            </div>
          )}
          <BundleView state={project.preview} />
        </>
      ) : desktop ? (
        <div className="project-actions">
          <button type="button" disabled={busy} onClick={() => open(() => pickNativeProject(transport))}>Open project</button>
          <button type="button" disabled={busy} onClick={() => open(() => createNativeProject(transport))}>New project</button>
          <button type="button" disabled={busy} onClick={() => open(() => createNativeProject(transport, true))}>New project from bundle</button>
        </div>
      ) : (
        <>
          <div className="project-actions">
            {canPickBrowserProject() && (
              <button type="button" disabled={busy} onClick={() => open(pickBrowserProject)}>Open project for in-place saving</button>
            )}
            <button type="button" disabled={busy} onClick={() => folderInput.current?.click()}>Open project folder</button>
            <button type="button" disabled={busy} onClick={() => zipInput.current?.click()}>Open project ZIP</button>
          </div>
          <form className="project-actions" onSubmit={newBrowserProject}>
            <label>Project name <input name="name" required maxLength={100} /></label>
            <button type="submit" disabled={busy}>New project</button>
          </form>
          <input ref={folderInput} type="file" hidden {...{ webkitdirectory: "" }} onChange={(event) => {
            const files = event.currentTarget.files;
            if (files?.length) {
              const entries = entriesFromFileList(files);
              open(() => browserProjectFromEntries(entries));
            }
            event.currentTarget.value = "";
          }} />
          <input ref={zipInput} type="file" hidden accept=".deifinu,.zip,application/zip" onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) open(async () => browserProjectFromEntries(await entriesFromArchive(file)));
            event.currentTarget.value = "";
          }} />
        </>
      )}
      {error && <p className="alert" role="alert">{error}</p>}
      <p className="muted" role="status">{busy ? "Working…" : message}</p>
    </section>
  );
}
