import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { entriesFromFileList, readBundle } from "../bundle";
import { entriesFromArchive } from "../bundle/fromArchive";
import { createNativeProject, pickNativeProject } from "../editor/nativeProject";
import type { GlobalScriptOperation } from "../editor/globalScriptEdits";
import type { InternalTagOperation } from "../editor/internalTagEdits";
import { planProjectGlobalScriptEdit, planProjectInternalTagEdit } from "../editor/projectContentEdits";
import { rebaseProjectChanges } from "../editor/projectExternalChanges";
import { planLiveProjectEdit } from "../editor/projectLiveEdits";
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
import {
  AlertIcon, ArrowLeftIcon, CodeIcon, DownloadIcon, EditIcon, PlayIcon, PlusIcon, SaveIcon, TagIcon, UndoIcon,
} from "./Icons";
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

type ProjectRebase = Awaited<ReturnType<typeof rebaseProjectChanges>>;
type ConflictChoices = ReadonlyMap<string, "local" | "external">;
type LiveLinkState = "off" | "on" | "paused";

interface LiveBatch {
  id: string;
  sessionId: string;
  dryRun: boolean;
  batch: unknown;
  expiresAt: number;
}

function readLiveBatch(value: unknown): LiveBatch | undefined {
  if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string"
    || !("sessionId" in value) || typeof value.sessionId !== "string" || !("batch" in value)
    || !("dryRun" in value) || typeof value.dryRun !== "boolean"
    || !("expiresAt" in value) || typeof value.expiresAt !== "number") return undefined;
  return { id: value.id, sessionId: value.sessionId, dryRun: value.dryRun, batch: value.batch, expiresAt: value.expiresAt };
}

function hostErrorCode(cause: unknown): unknown {
  return typeof cause === "object" && cause && "code" in cause ? cause.code : undefined;
}

interface OpenProject {
  snapshot: ProjectSnapshot;
  changes: readonly ProjectChange[];
  draftId: string | null;
  preview: ProjectPreview;
  undo: readonly UndoEntry[];
  selected: string | null;
  recovery: { state: "available" | "conflict"; draft: StoredProjectRecovery } | null;
  external?: ProjectRebase;
  review?: { snapshot: ProjectSnapshot; conflicts: ProjectRebase["conflicts"] } | undefined;
}

async function rebaseUndo(current: OpenProject, next: ProjectSnapshot, rebased: ProjectRebase, choices?: ConflictChoices) {
  const history: UndoEntry[] = [];
  const diskFiles = new Map(next.files.map((file) => [file.path, file]));
  let before = current.changes;
  let after = rebased.changes;
  for (const entry of [...current.undo].reverse()) {
    before = await mergeProjectChanges(current.snapshot, before, entry.changes);
    let previous: ProjectRebase;
    try {
      previous = await rebaseProjectChanges(current.snapshot, next, before, choices);
    } catch (cause) {
      if (hostErrorCode(cause) === "project_changed" || hostErrorCode(cause) === "editor_file_unavailable") break;
      throw cause;
    }
    if (previous.conflicts.length) break;
    const restored = new Map(previous.changes.map(({ path, bytes }) => [path, bytes]));
    const replaced = new Map(after.map(({ path, bytes }) => [path, bytes]));
    const inverse: ProjectChange[] = [];
    for (const path of new Set([...restored.keys(), ...replaced.keys()])) {
      const disk = diskFiles.get(path);
      const bytes = restored.has(path) ? restored.get(path)! : await disk?.readBytes() ?? null;
      const currentBytes = replaced.has(path) ? replaced.get(path)! : await disk?.readBytes() ?? null;
      if (bytes === currentBytes || (bytes && currentBytes && bytes.length === currentBytes.length
        && bytes.every((value, index) => value === currentBytes[index]))) continue;
      inverse.push({ path, bytes });
    }
    if (inverse.length) history.unshift({ changes: inverse, selected: entry.selected });
    after = previous.changes;
  }
  return history;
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

const editorWidth = "(min-width: 960px)";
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
  const operationRevision = useRef(0);
  const workspace = useRef<HTMLElement>(null);
  const conflictHeading = useRef<HTMLHeadingElement>(null);
  const canvasPointer = useRef<number | null>(null);
  const [project, setProject] = useState<OpenProject | null>(null);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<"edit" | "run" | "scripts" | "tags" | "problems" | "export">("edit");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [liveLink, setLiveLink] = useState<LiveLinkState>("off");
  const editorWide = useSyncExternalStore(observeEditorWidth, isEditorWide, () => false);
  const dirty = Boolean(project?.changes.length);
  const blocked = busy || Boolean(project?.review);
  const zipRequired = !desktop && Boolean(project?.snapshot.save && project.changes.some(({ bytes }) => bytes === null));

  const review = project?.review;
  useEffect(() => { if (review) conflictHeading.current?.focus(); }, [review]);

  useEffect(() => {
    if (desktop || !dirty) return;
    function beforeUnload(event: BeforeUnloadEvent): void {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [desktop, dirty]);

  useEffect(() => {
    function releasePointer(event: PointerEvent): void {
      if (canvasPointer.current === event.pointerId) canvasPointer.current = null;
    }
    window.addEventListener("pointerup", releasePointer);
    window.addEventListener("pointercancel", releasePointer);
    return () => {
      window.removeEventListener("pointerup", releasePointer);
      window.removeEventListener("pointercancel", releasePointer);
    };
  }, []);

  function interacting(): boolean {
    const focused = document.activeElement;
    return canvasPointer.current !== null || Boolean(focused && workspace.current?.contains(focused)
      && focused.matches("textarea, select, [contenteditable=true], input:not([type=button],[type=checkbox],[type=radio],[type=submit])"));
  }

  const refresh = useEffectEvent(async (cancelled: () => boolean) => {
    if (!project?.snapshot.reload || project.recovery || project.review || active.current || interacting()) return;
    const revision = operationRevision.current;
    const next = await project.snapshot.reload();
    if (!next || cancelled() || revision !== operationRevision.current || active.current || interacting()) return;
    run(() => applyExternal(project, next));
  });

  const receiveLiveBatch = useEffectEvent((value: unknown) => {
    const request = readLiveBatch(value);
    if (!request) return;
    const { id, sessionId, dryRun, batch, expiresAt } = request;
    const reply = (result: object) => transport.request("host.editor.liveLinkResult", { id, sessionId, result });
    const fail = (code: string, message: string) => reply({
      ok: false, changed: [], hash: null, diagnostics: [{ severity: "error", code, message }],
    });
    if (liveLink !== "on" || !project || project.snapshot.nativeSessionId !== sessionId || active.current
      || project.recovery || project.review || panel === "export" || interacting() || project.preview.status !== "ready") {
      void fail("editor_busy", "The editor is busy or the project changed. Check the app before sending another batch.")
        .catch((cause: unknown) => setError(errorMessage(cause)));
      return;
    }
    const { snapshot, preview: { bundle } } = project;
    run(async () => {
      let result: object;
      try {
        if (await snapshot.reload?.()) {
          await fail("project_changed", "Wait for the editor to reload the changes on disk.");
          return;
        }
        const plan = await planLiveProjectEdit(snapshot, project.changes, bundle, batch);
        const ok = !plan.diagnostics.some(({ severity }) => severity === "error");
        if (Date.now() >= expiresAt) {
          await fail("live_request_expired", "The editor did not finish planning this edit in time.");
          return;
        }
        if (ok && !dryRun && plan.edits.length) {
          const selected = plan.selected === undefined ? project.selected : plan.selected;
          await applyEdit(project, plan.edits, selected);
          setMessage("Agent batch applied. Use Undo to undo the batch.");
        }
        result = { ok, hash: plan.hash, diagnostics: plan.diagnostics,
          changed: ok ? plan.edits.map(({ path }) => path).filter((path) => path.startsWith("source/")) : [],
          ...(ok && { data: { ...plan.data, dryRun } }),
        };
      } catch (cause) {
        const code = hostErrorCode(cause);
        await fail(typeof code === "string" ? code : "editor_failed", errorMessage(cause));
        return;
      }
      await reply(result);
    });
  });

  useEffect(() => transport.subscribe?.("host.editor.liveBatch", (value) => receiveLiveBatch(value)), [transport]);

  useEffect(() => {
    if (!project?.snapshot.reload || project.recovery || project.review) return;
    let cancelled = false;
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending) return;
      pending = true;
      void refresh(() => cancelled).catch((cause: unknown) => {
        if (cancelled || active.current) return;
        const code = hostErrorCode(cause);
        if (code !== "project_locked" && code !== "editor_session_unavailable") setError(errorMessage(cause));
      }).finally(() => { pending = false; });
    }, 750);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [project]);

  async function setNativeDirty(value: boolean): Promise<void> {
    if (desktop) await transport.request("host.editor.dirty", { dirty: value });
  }

  function run(action: () => Promise<void>): void {
    if (active.current) return;
    active.current = true;
    operationRevision.current++;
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
      setLiveLink("off");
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

  async function applyExternal(current: OpenProject, next: ProjectSnapshot, choices?: ConflictChoices): Promise<void> {
    const rebased = await rebaseProjectChanges(current.snapshot, next, current.changes, choices);
    if (rebased.conflicts.length) {
      setProject({ ...current, review: { snapshot: next, conflicts: rebased.conflicts } });
      return;
    }
    const rendered = await preview(next, rebased.changes);
    if (rendered.status === "error") throw new Error(rendered.errors.join("\n"));
    const undo = await rebaseUndo(current, next, rebased, choices);
    let draftId = current.draftId;
    if (rebased.changes.length) {
      const draft = await writeProjectRecovery(next.recoveryKey,
        { versions: projectVersions(next), changes: rebased.changes }, draftId);
      draftId = draft.id;
    }
    let snapshot: ProjectSnapshot;
    try {
      snapshot = await next.acceptReload?.() ?? next;
    } catch (cause) {
      if (draftId && draftId !== current.draftId) {
        const draft = await writeProjectRecovery(current.snapshot.recoveryKey,
          { versions: projectVersions(current.snapshot), changes: current.changes }, draftId);
        draftId = draft.id;
      }
      setProject({ ...current, draftId, review: undefined });
      const code = hostErrorCode(cause);
      if (code !== "editor_reload_stale" && code !== "editor_session_unavailable") throw cause;
      setMessage("The project changed again. Checking the latest disk version.");
      return;
    }
    try {
      if (!rebased.changes.length && draftId) {
        await clearProjectRecovery(snapshot.recoveryKey, draftId);
        draftId = null;
        await setNativeDirty(false);
      }
    } finally {
      // The desktop has accepted this version. Stay on that session even if recovery storage reports an error.
      if (panel === "export") setPanel("edit");
      setProject({ ...current, snapshot, changes: rebased.changes, draftId, preview: rendered, undo, external: rebased, review: undefined });
    }
    setMessage(undo.length < current.undo.length
      ? "Agent changes loaded. Some earlier undo steps overlap the disk changes."
      : "Agent changes loaded.");
  }

  function resolveExternal(event: FormEvent<HTMLFormElement>, current: OpenProject): void {
    event.preventDefault();
    if (!current.review) return;
    const { conflicts, snapshot } = current.review;
    const form = new FormData(event.currentTarget);
    const choices = new Map<string, "local" | "external">();
    for (const [index, conflict] of conflicts.entries()) {
      const value = form.get(`conflict-${index}`);
      if (value !== "local" && value !== "external") return;
      choices.set(conflict.id, value);
    }
    run(async () => {
      const latest = await current.snapshot.reload?.() ?? snapshot;
      await applyExternal(current, latest, latest.nativeSessionId === snapshot.nativeSessionId ? choices : undefined);
    });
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
      const paths = new Set(changes.map(({ path }) => path));
      await Promise.all(current.snapshot.files.filter(({ path }) => paths.has(path)).map((file) => file.readBytes()));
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
      await project?.snapshot.close?.();
      setLiveLink("off");
      if (dirty) await setNativeDirty(false);
      action();
    });
  }

  function changeLiveLink(state: LiveLinkState): void {
    run(async () => {
      const { state: updated } = await transport.request<{ state: LiveLinkState }>("host.editor.setLiveLink",
        { sessionId: project?.snapshot.nativeSessionId, state });
      setLiveLink(updated);
    });
  }

  const projectName = project?.preview.status === "ready" ? project.preview.bundle.manifest.name : project?.snapshot.name;

  return (
    <section ref={workspace} aria-labelledby="editor-heading" className="project-workspace" onPointerDownCapture={(event) => {
      if (event.target instanceof Element && event.target.closest(".project-canvas")) canvasPointer.current = event.pointerId;
    }} onKeyDown={(event) => {
      if (!project || blocked || (!event.ctrlKey && !event.metaKey) || event.shiftKey || event.key.toLowerCase() !== "z" ||
          event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (project.undo.length) {
        event.preventDefault();
        undoLast(project);
      }
    }}>
      <div className="project-studio-bar">
        <div className="project-studio-bar__left">
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => closeProject(onBack)}>
            <ArrowLeftIcon size={14} />
            Back to viewer
          </button>
          <h2 id="editor-heading">{project ? projectName : "Screen editor"}</h2>
          {project && dirty && <span className="project-unsaved" role="status">Unsaved changes</span>}
        </div>
        {project && (
          <>
            <nav className="project-studio-tabs" aria-label="Editor views">
              {editorWide && (
                <button type="button" disabled={blocked || Boolean(project.recovery)}
                  aria-pressed={panel === "edit"}
                  onClick={() => setPanel("edit")}>
                  <EditIcon size={14} />
                  Edit screens
                </button>
              )}
              {editorWide && (
                <button type="button" disabled={blocked || Boolean(project.recovery)}
                  aria-pressed={panel === "run"}
                  onClick={() => setPanel(panel === "run" ? "edit" : "run")}>
                  <PlayIcon size={14} />
                  Inspect and run
                </button>
              )}
              {project.preview.status === "ready" && !project.recovery && (
                <>
                  <button type="button" disabled={blocked} aria-pressed={panel === "scripts"}
                    onClick={() => setPanel(panel === "scripts" ? "edit" : "scripts")}>
                    <CodeIcon size={14} />
                    Global scripts
                  </button>
                  <button type="button" disabled={blocked} aria-pressed={panel === "tags"}
                    onClick={() => setPanel(panel === "tags" ? "edit" : "tags")}>
                    <TagIcon size={14} />
                    Internal tags
                  </button>
                  <button type="button" disabled={blocked} aria-pressed={panel === "problems"}
                    onClick={() => setPanel(panel === "problems" ? "edit" : "problems")}>
                    <AlertIcon size={14} />
                    Problems
                  </button>
                  <button type="button" disabled={blocked} aria-pressed={panel === "export"}
                    onClick={() => setPanel(panel === "export" ? "edit" : "export")}>
                    Export to TIA
                  </button>
                </>
              )}
            </nav>
            <div className="project-studio-bar__right" aria-label="Project actions">
              {(editorWide || panel === "scripts" || panel === "tags") && (
                <button type="button" className="btn-secondary" disabled={blocked || !project.undo.length}
                  title="Undo (Ctrl+Z)" onClick={() => undoLast(project)}>
                  <UndoIcon size={14} />
                  Undo
                </button>
              )}
              {project.snapshot.save && (
                <button type="button" disabled={blocked || zipRequired || Boolean(project.recovery)} onClick={() => save(project)}>
                  <SaveIcon size={14} />
                  Save project
                </button>
              )}
              {desktop && project.snapshot.nativeSessionId && (liveLink === "off" ? (
                <button type="button" className="btn-secondary" disabled={blocked || Boolean(project.recovery)} onClick={() => changeLiveLink("on")}>
                  Enable live link
                </button>
              ) : (
                <>
                  <button type="button" className="btn-secondary" disabled={busy} onClick={() => changeLiveLink(liveLink === "on" ? "paused" : "on")}>
                    {liveLink === "on" ? "Pause live link" : "Resume live link"}
                  </button>
                  <button type="button" className="btn-secondary" disabled={busy} onClick={() => changeLiveLink("off")}>Disable live link</button>
                </>
              ))}
              {!desktop && (
                <button type="button" className="btn-secondary" disabled={busy} onClick={() => run(() => downloadProjectZip({
                  ...project.snapshot,
                  name: projectName ?? project.snapshot.name,
                }, project.changes))}>
                  <DownloadIcon size={14} />
                  Download project ZIP
                </button>
              )}
              <button type="button" className="btn-ghost" disabled={busy} onClick={() => closeProject(() => setProject(null))}>
                Close project
              </button>
            </div>
          </>
        )}
      </div>
      {project ? (
        <>
          {project.review && (
            <form key={project.review.snapshot.nativeSessionId} className="project-recovery" aria-labelledby="agent-conflict-heading"
              onSubmit={(event) => resolveExternal(event, project)}>
              <h3 ref={conflictHeading} id="agent-conflict-heading" tabIndex={-1}>Resolve agent changes</h3>
              <p>Choose which version to keep for each conflict.</p>
              {project.review.conflicts.map(({ id, label }, index) => (
                <fieldset key={id} disabled={busy}>
                  <legend>{label}</legend>
                  <label><input type="radio" required name={`conflict-${index}`} value="local" /> Keep my edit</label>{" "}
                  <label><input type="radio" required name={`conflict-${index}`} value="external" /> Keep disk version</label>
                </fieldset>
              ))}
              <div className="project-actions"><button type="submit" disabled={busy}>Apply choices</button></div>
            </form>
          )}
          {Boolean(project.external?.external.length) && (
            <details className="project-recovery">
              <summary>Agent changes loaded from disk</summary>
              <ul>{project.external?.externalPaths.map((path) => <li key={path}>{path}</li>)}</ul>
            </details>
          )}
          {zipRequired && <p role="status">Download the project ZIP to keep these renames or deletions.</p>}
          {editorWide && panel === "edit" && project.preview.status === "ready" && !project.recovery && !project.review && (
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
            <ProjectGlobalScripts snapshot={project.snapshot} changes={project.changes} busy={blocked}
              onApply={(operation, done) => editGlobalScript(project, operation, done)} />
          ) : panel === "tags" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectInternalTags snapshot={project.snapshot} changes={project.changes} busy={blocked}
              onApply={(operation, done) => editInternalTags(project, operation, done)} />
          ) : panel === "problems" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectProblems bundle={project.preview.bundle} />
          ) : panel === "export" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectImportPanel transport={transport} bundle={project.preview.bundle} snapshot={project.snapshot}
              unsaved={dirty} busy={blocked} run={run} />
          ) : editorWide && panel === "edit" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectScreenEditor bundle={project.preview.bundle} draftViews={project.preview.draftViews ?? emptyDraftViews}
              selected={project.selected} disabled={blocked} external={project.external?.external}
              onSelect={(selected) => setProject({ ...project, selected })}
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
        <div className="project-start-grid">
          <section className="project-start-card" aria-labelledby="new-project-heading">
            <h3 id="new-project-heading">Create a new project</h3>
            <p className="muted">Start from a blank WinCC Unified editing workspace in your browser.</p>
            <form className="project-start-form" onSubmit={newBrowserProject}>
              <label>Project name <input name="name" required maxLength={100} placeholder="e.g. Mixer line HMI" /></label>
              <button type="submit" disabled={busy}>
                <PlusIcon size={15} />
                New project
              </button>
            </form>
          </section>
          <section className="project-start-card" aria-labelledby="open-project-heading">
            <h3 id="open-project-heading">Open an existing project</h3>
            <p className="muted">Continue editing a saved project folder or portable <code>.deifinu</code> ZIP archive.</p>
            <div className="project-start-actions">
              {canPickBrowserProject() && (
                <button type="button" disabled={busy} onClick={() => open(pickBrowserProject)}>Open project for in-place saving</button>
              )}
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => folderInput.current?.click()}>Open project folder</button>
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => zipInput.current?.click()}>Open project ZIP</button>
            </div>
          </section>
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
        </div>
      )}
      {error && <p className="alert" role="alert">{error}</p>}
      <p className="muted" role="status">{busy ? "Working…" : message}</p>
    </section>
  );
}
