import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { entriesFromFileList, readBundle } from "../bundle";
import { entriesFromArchive } from "../bundle/fromArchive";
import { createNativeProject, pickNativeProject } from "../editor/nativeProject";
import type { GlobalScriptOperation } from "../editor/globalScriptEdits";
import type { InternalTagOperation } from "../editor/internalTagEdits";
import { planProjectGlobalScriptEdit, planProjectInternalTagEdit } from "../editor/projectContentEdits";
import {
  invertProjectChanges, mergeProjectChanges, projectEntries, projectRecoveryState, projectVersions, type ProjectChange, type ProjectSnapshot,
} from "../editor/projectFiles";
import {
  clearProjectRecovery, readProjectRecovery, writeProjectRecovery, type StoredProjectRecovery,
} from "../editor/projectRecovery";
import {
  browserProjectFromEntries, canPickBrowserProject, createBrowserProject, downloadProjectZip, pickBrowserProject,
} from "../editor/projectStorage";
import { planProjectScreenChange, type ProjectScreenCommand } from "../editor/projectScreens";
import { planProjectScreenEdits, previewProjectScreenSeries } from "../editor/projectScreenEdits";
import { recordAuthoredGlobalScript, recordAuthoredProjectScript } from "../editor/projectScripts";
import type { ScreenEditOperation } from "../editor/screenEdits";
import { errorMessage } from "../errorMessage";
import type { ScreenView } from "../generated/types";
import type { BundleState } from "../store";
import type { HostTransport } from "../transport";
import { BundleView } from "./BundleView";
import { ProjectGlobalScripts } from "./ProjectGlobalScripts";
import { ProjectImportPanel } from "./ProjectImportPanel";
import { ProjectInternalTags } from "./ProjectInternalTags";
import { ProjectProblems } from "./ProjectProblems";
import { ProjectScreenEditor } from "./ProjectScreenEditor";
import "./projectWorkspace.css";

type ProjectPreview = BundleState & { draftViews?: ReadonlySet<string> };

interface UndoEntry {
  changes: readonly ProjectChange[];
  selected: string | null;
}

interface OpenProject {
  snapshot: ProjectSnapshot;
  changes: readonly ProjectChange[];
  draftId: string | null;
  preview: ProjectPreview;
  undo: readonly UndoEntry[];
  selected: string | null;
  recovery: { state: "available" | "conflict"; draft: StoredProjectRecovery } | null;
}

async function preview(snapshot: ProjectSnapshot, changes?: readonly ProjectChange[]): Promise<ProjectPreview> {
  const entries = projectEntries(snapshot, changes);
  const result = await readBundle(entries);
  if (!result.ok) return { status: "error", errors: result.errors };
  const metadataFile = entries.find(({ path }) => path === ".editor/project.json");
  if (!metadataFile) return { status: "error", errors: ["The editor needs .editor/project.json."] };
  const metadata = JSON.parse(await metadataFile.read()) as { drafts?: { viewPath: string }[] };
  return { status: "ready", bundle: result.bundle, draftViews: new Set(metadata.drafts?.map(({ viewPath }) => viewPath)) };
}

const editorWidth = "(min-width: 1280px)";
const emptyDraftViews = new Set<string>();

function isEditorWide(): boolean {
  return window.matchMedia?.(editorWidth).matches ?? false;
}

function observeEditorWidth(listener: () => void): () => void {
  const width = window.matchMedia?.(editorWidth);
  width?.addEventListener("change", listener);
  return () => width?.removeEventListener("change", listener);
}

export function ProjectWorkspace({ transport, onBack }: { transport: HostTransport; onBack: () => void }) {
  const desktop = transport.mode === "desktop";
  const folderInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  const [project, setProject] = useState<OpenProject | null>(null);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<"edit" | "run" | "scripts" | "tags" | "problems" | "export">("edit");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const editorWide = useSyncExternalStore(observeEditorWidth, isEditorWide, () => false);
  const dirty = Boolean(project?.changes.length);
  const zipRequired = !desktop && Boolean(project?.snapshot.save && project.changes.some(({ bytes }) => bytes === null));

  useEffect(() => {
    if (desktop || !dirty) return;
    function beforeUnload(event: BeforeUnloadEvent): void {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [desktop, dirty]);

  async function setNativeDirty(value: boolean): Promise<void> {
    if (desktop) await transport.request("host.editor.dirty", { dirty: value });
  }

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
      const opened: OpenProject = {
        snapshot, changes: [], draftId: null, preview: rendered, recovery: null, selected: null, undo: [],
      };
      setPanel("edit");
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

  async function publishChanges(
    current: OpenProject,
    changes: readonly ProjectChange[],
    selected: string | null,
    undo: readonly UndoEntry[],
    onPublished?: (preview: ProjectPreview) => void,
  ): Promise<void> {
    const rendered = await preview(current.snapshot, changes);
    if (rendered.status === "error") throw new Error(rendered.errors.join("\n"));
    let draftId: string | null = null;
    if (changes.length > 0) {
      const reserveCloseWarning = current.draftId === null;
      if (reserveCloseWarning) await setNativeDirty(true);
      try {
        const draft = await writeProjectRecovery(current.snapshot.recoveryKey, {
          versions: projectVersions(current.snapshot), changes,
        }, current.draftId);
        draftId = draft.id;
      } catch (error) {
        if (reserveCloseWarning) await setNativeDirty(false);
        throw error;
      }
    } else if (current.draftId) {
      await clearProjectRecovery(current.snapshot.recoveryKey, current.draftId);
      await setNativeDirty(false);
    }
    onPublished?.(rendered);
    setProject({ ...current, changes, draftId, preview: rendered, selected, undo });
  }

  async function applyEdit(current: OpenProject, edits: readonly ProjectChange[], selected = current.selected,
    onPublished?: (preview: ProjectPreview) => void): Promise<void> {
    if (!edits.length) return;
    const changes = await mergeProjectChanges(current.snapshot, current.changes, edits);
    const inverse = await invertProjectChanges(current.snapshot, current.changes, edits);
    const undo = [...current.undo.slice(-49), { changes: inverse, selected: current.selected }];
    await publishChanges(current, changes, selected, undo, onPublished);
  }

  function undoLast(current: OpenProject): void {
    const previous = current.undo.at(-1);
    if (!previous) return;
    run(async () => {
      if (panel === "export") setPanel("edit");
      const changes = await mergeProjectChanges(current.snapshot, current.changes, previous.changes);
      await publishChanges(current, changes, previous.selected, current.undo.slice(0, -1));
    });
  }

  function changeScreen(current: OpenProject, command: ProjectScreenCommand, onDone?: () => void): void {
    run(async () => {
      const result = await planProjectScreenChange(projectEntries(current.snapshot, current.changes), command);
      await applyEdit(current, result.changes, result.viewPath);
      onDone?.();
    });
  }

  function editScreen(
    current: OpenProject, screen: ScreenView, viewPath: string, operations: readonly ScreenEditOperation[],
    onDone?: () => void, authoredInPanel = false,
  ): void {
    run(async () => {
      const bundle = current.preview.status === "ready" ? current.preview.bundle : undefined;
      const edits = await planProjectScreenEdits(projectEntries(current.snapshot, current.changes), screen, viewPath, operations, bundle);
      await applyEdit(current, edits, viewPath, (rendered) => {
        if (authoredInPanel && bundle && rendered.status === "ready" && operations.length === 1) {
          recordAuthoredProjectScript(current.snapshot.recoveryKey, screen.sourcePath, operations[0]!,
            bundle.scriptCatalog, rendered.bundle.scriptCatalog);
        }
      });
      onDone?.();
    });
  }
  function editGlobalScript(
    current: OpenProject, operation: GlobalScriptOperation,
    done: (notices: readonly { message: string; path?: string }[]) => void,
  ): void {
    run(async () => {
      const before = current.preview.status === "ready" ? current.preview.bundle.scriptCatalog : undefined;
      const result = await planProjectGlobalScriptEdit(projectEntries(current.snapshot, current.changes), operation);
      await applyEdit(current, result.edits, current.selected, (rendered) => {
        if (before && rendered.status === "ready" && operation.op !== "deleteGlobalScript") {
          recordAuthoredGlobalScript(current.snapshot.recoveryKey, result.sources, before, rendered.bundle.scriptCatalog, operation);
        }
      });
      done(result.diagnostics);
    });
  }
  function editInternalTags(current: OpenProject, operation: InternalTagOperation, done: () => void): void {
    run(async () => {
      const { edits } = await planProjectInternalTagEdit(projectEntries(current.snapshot, current.changes), operation);
      await applyEdit(current, edits);
      done();
    });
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
      await applyEdit(current, [{ path: "bundle.json", bytes }]);
      setMessage("Project name updated. Save the project to keep the change.");
    });
  }

  function restoreDraft(current: OpenProject): void {
    if (current.recovery?.state !== "available") return;
    const { changes, id } = current.recovery.draft;
    run(async () => {
      const rendered = await preview(current.snapshot, changes);
      if (rendered.status === "error") throw new Error(rendered.errors.join("\n"));
      if (changes.length) await setNativeDirty(true);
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
      if (panel === "export") setPanel("edit");
      setProject({ ...current, snapshot, changes: [], draftId: null, preview: rendered, recovery: null });
      setMessage("Project saved.");
      if (current.draftId) {
        await setNativeDirty(false);
        await clearProjectRecovery(snapshot.recoveryKey, current.draftId);
      }
    });
  }

  function closeProject(action: () => void): void {
    if (dirty && !window.confirm("Close this project with unsaved changes? The recovery copy will be kept.")) return;
    run(async () => {
      if (dirty) await setNativeDirty(false);
      action();
    });
  }

  const projectName = project?.preview.status === "ready" ? project.preview.bundle.manifest.name : project?.snapshot.name;

  return (
    <section aria-labelledby="editor-heading" className="project-workspace" onKeyDown={(event) => {
      if (!project || busy || (!event.ctrlKey && !event.metaKey) || event.shiftKey || event.key.toLowerCase() !== "z" ||
          event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (project.undo.length) {
        event.preventDefault();
        undoLast(project);
      }
    }}>
      <div className="project-actions">
        <h2 id="editor-heading">Screen editor</h2>
        <button type="button" disabled={busy} onClick={() => closeProject(onBack)}>Back to viewer</button>
      </div>
      {project ? (
        <>
          <div className="project-actions" aria-label="Project actions">
            <strong>{projectName}</strong>
            {dirty && <span className="project-unsaved" role="status">Unsaved changes</span>}
            {editorWide && <button type="button" disabled={busy || Boolean(project.recovery)}
              onClick={() => setPanel(panel === "run" ? "edit" : "run")}>
              {panel === "run" ? "Edit screens" : "Inspect and run"}
            </button>}
            {(editorWide || panel === "scripts" || panel === "tags") && <button type="button" disabled={busy || !project.undo.length}
              onClick={() => undoLast(project)}>Undo</button>}
            {project.preview.status === "ready" && !project.recovery && <>
              <button type="button" disabled={busy} aria-pressed={panel === "scripts"}
                onClick={() => setPanel(panel === "scripts" ? "edit" : "scripts")}>Global scripts</button>
              <button type="button" disabled={busy} aria-pressed={panel === "tags"}
                onClick={() => setPanel(panel === "tags" ? "edit" : "tags")}>Internal tags</button>
              <button type="button" disabled={busy} aria-pressed={panel === "problems"}
                onClick={() => setPanel(panel === "problems" ? "edit" : "problems")}>Problems</button>
              <button type="button" disabled={busy} aria-pressed={panel === "export"}
                onClick={() => setPanel(panel === "export" ? "edit" : "export")}>Export to TIA</button>
            </>}
            {project.snapshot.save && (
              <button type="button" disabled={busy || zipRequired || Boolean(project.recovery)} onClick={() => save(project)}>Save project</button>
            )}
            {!desktop && (
              <button type="button" disabled={busy} onClick={() => run(() => downloadProjectZip({
                ...project.snapshot,
                name: projectName ?? project.snapshot.name,
              }, project.changes))}>Download project ZIP</button>
            )}
            <button type="button" disabled={busy} onClick={() => closeProject(() => setProject(null))}>Close project</button>
          </div>
          {zipRequired && <p role="status">Download the project ZIP to keep these renames or deletions.</p>}
          {editorWide && panel === "edit" && project.preview.status === "ready" && !project.recovery && (
            <details className="project-name-settings">
              <summary>Project settings</summary>
              <form key={projectName} className="project-actions" onSubmit={(event) => setProjectName(event, project)}>
                <label>Project name <input name="name" required maxLength={100} defaultValue={projectName} /></label>
                <button type="submit" disabled={busy}>Apply name</button>
              </form>
            </details>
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
          {panel === "scripts" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectGlobalScripts snapshot={project.snapshot} changes={project.changes} busy={busy}
              onApply={(operation, done) => editGlobalScript(project, operation, done)} />
          ) : panel === "tags" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectInternalTags snapshot={project.snapshot} changes={project.changes} busy={busy}
              onApply={(operation, done) => editInternalTags(project, operation, done)} />
          ) : panel === "problems" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectProblems bundle={project.preview.bundle} />
          ) : panel === "export" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectImportPanel transport={transport} bundle={project.preview.bundle} snapshot={project.snapshot}
              unsaved={dirty} busy={busy} run={run} />
          ) : editorWide && panel === "edit" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectScreenEditor bundle={project.preview.bundle} draftViews={project.preview.draftViews ?? emptyDraftViews}
              selected={project.selected} disabled={busy} onSelect={(selected) => setProject({ ...project, selected })}
              onScreenCommand={(command, onDone) => changeScreen(project, command, onDone)}
              onEdit={({ screen, viewPath }, operations, onDone) => editScreen(project, screen, viewPath, operations, onDone)}
              onScriptEdit={({ screen, viewPath }, operations) => editScreen(project, screen, viewPath, operations, undefined, true)}
              onPreviewSeries={({ screen, viewPath }, operation) => previewProjectScreenSeries(
                projectEntries(project.snapshot, project.changes), screen, viewPath, operation,
                project.preview.status === "ready" ? project.preview.bundle : undefined)} />
          ) : <>
            {!editorWide && <p className="muted">Widen the window to edit screens.</p>}
            <BundleView state={project.preview} projectScriptKey={project.snapshot.recoveryKey} />
          </>}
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
