import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type MutableRefObject } from "react";
import { entriesFromFileList, readBundle } from "../bundle";
import { entriesFromArchive } from "../bundle/fromArchive";
import { createNativeProject, pickNativeProject } from "../editor/nativeProject";
import type { GlobalScriptOperation } from "../editor/globalScriptEdits";
import type { InternalTagOperation } from "../editor/internalTagEdits";
import { planProjectGlobalScriptEdit, planProjectInternalTagEdit } from "../editor/projectContentEdits";
import { preservesReviewedPackages, rebaseProjectChanges } from "../editor/projectExternalChanges";
import { planLiveProjectEdit } from "../editor/projectLiveEdits";
import {
  invertProjectChanges, mergeProjectChanges, projectEntries, projectRecoveryState, projectVersions, sameProjectFiles,
  type ProjectChange, type ProjectSnapshot,
} from "../editor/projectFiles";
import {
  clearProjectRecovery, readProjectRecovery, writeProjectRecovery, type StoredProjectRecovery,
} from "../editor/projectRecovery";
import {
  browserProjectFromEntries, canPickBrowserProject, createBrowserProject, downloadProjectZip, pickBrowserProject,
} from "../editor/projectStorage";
import {
  planEmbedRegistryFaceplate, type EmbeddedRegistryFaceplateResult,
} from "../editor/projectFaceplates";
import { planProjectScreenChange, type ProjectScreenCommand } from "../editor/projectScreens";
import { planProjectScreenEdits, previewProjectScreenSeries } from "../editor/projectScreenEdits";
import { recordAuthoredGlobalScript } from "../editor/projectScripts";
import type { OpenedBundle } from "../bundle";
import type { RenderPoint } from "../render/normalize";
import {
  getFaceplateRegistry, pickFaceplateRegistry, readRegistryFaceplatePackage,
  type FaceplateRegistryEntry, type FaceplateRegistrySelection,
} from "../transport/faceplateRegistry";
import { ScriptContext, ScriptDraftBook, type ScriptDraft, type ScriptWorkspace } from "../scriptEditing/drafts";
import { ScriptExpansion, ScriptResolution, type Destination } from "../scriptEditing/ScriptDialogs";
import { LanguageHost } from "../scriptEditing/LanguageTools";
import { LanguageSession, type Location } from "../scriptEditing/languageSession";
import { resourceJump, type ResourceJump } from "../scriptEditing/resourceNavigation";
import { currentSeed, planSubmission } from "../scriptEditing/submission";
import type { ScreenEditOperation } from "../editor/screenEdits";
import { authoredSize } from "../editor/workspaceGeometry";
import { errorMessage } from "../errorMessage";
import type { ScreenView } from "../generated/types";
import type { BundleState } from "../store";
import { HostError, type HostTransport } from "../transport";
import {
  AlertIcon, ArrowLeftIcon, CodeIcon, DownloadIcon, EditIcon, PlayIcon, PlusIcon, SaveIcon, TagIcon, UndoIcon,
} from "./Icons";
import { BundleSummary } from "./BundleSummary";
import { BundleView } from "./BundleView";
import { ProjectGlobalScripts } from "./ProjectGlobalScripts";
import { ProjectImportPanel } from "./ProjectImportPanel";
import { ProjectInternalTags } from "./ProjectInternalTags";
import { ProjectProblems } from "./ProjectProblems";
import { registryPlacement, type RegistryFaceplateOption } from "./ProjectObjectTools";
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
type ReopenReason = "save" | "reload" | "close" | "reconcile";

interface EditChecks {
  beforeCommit?: (candidate: OpenedBundle) => Promise<void>;
  checkDeadline?: () => void;
}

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

function lostSession(snapshot: ProjectSnapshot, cause: unknown): boolean {
  const code = hostErrorCode(cause);
  return Boolean(snapshot.nativeSessionId) && (code === "timeout" || code === "disposed" ||
    code === "editor_session_unavailable" || code === "editor_outcome_unknown");
}

interface OpenProject {
  snapshot: ProjectSnapshot;
  creationReport?: ProjectSnapshot["workspaceAdjustments"];
  changes: readonly ProjectChange[];
  draftId: string | null;
  preview: ProjectPreview;
  refresh?: string | undefined;
  uncertain?: { action: ReopenReason; draft: StoredProjectRecovery | null } | undefined;
  cleanup?: { draftId?: string; dirty?: boolean } | undefined;
  undo: readonly UndoEntry[];
  selected: string | null;
  recovery: { state: "available" | "conflict"; draft: StoredProjectRecovery } | null;
  external?: ProjectRebase;
  review?: { snapshot: ProjectSnapshot; conflicts: ProjectRebase["conflicts"]; revision: number } | undefined;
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
    if (choices && current.review &&
        !preservesReviewedPackages(current.review.conflicts, choices, after, entry.changes, inverse)) break;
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
  const reservedScriptPaths = entries.map(entry => entry.path).filter(path =>
    !result.bundle.entries.has(path) && /^source\/(?:.*\/)?scripts\/.+\.hmi\.(?:yml|js)$/iu.test(path));
  const bundle = reservedScriptPaths.length ? { ...result.bundle, reservedScriptPaths } : result.bundle;
  return { status: "ready", bundle, draftViews: new Set(metadata.drafts?.map(({ viewPath }) => viewPath)) };
}

const editorWidth = "(min-width: 960px)";
const emptyDraftViews = new Set<string>();

function closeWarning(snapshot: ProjectSnapshot) {
  if (snapshot.recoveryKey.startsWith("new:")) {
    return "This new project cannot be recovered after closing. Check that you downloaded the latest ZIP. Close anyway?";
  }
  if (snapshot.recoveryKey.startsWith("portable:")) {
    return "Close this project? Reopen the same original files in this browser to recover applied changes. Check your ZIP download first.";
  }
  return "Close this project with unsaved changes? The recovery copy of applied changes will be kept.";
}

function isEditorWide(): boolean {
  return window.matchMedia?.(editorWidth).matches ?? false;
}

function observeEditorWidth(listener: () => void): () => void {
  const width = window.matchMedia?.(editorWidth);
  width?.addEventListener("change", listener);
  return () => width?.removeEventListener("change", listener);
}

export type WorkspacePanel = "edit" | "run" | "scripts" | "tags" | "problems" | "export";

export interface WorkspaceShellExternalOpen {
  id: number;
  action: () => Promise<ProjectSnapshot | null>;
  promotedFromBundle?: boolean;
  initialPanel?: WorkspacePanel;
}

export interface WorkspaceShellState {
  hasProject: boolean;
  projectName: string | null;
  dirty: boolean;
  unsaved: boolean;
  busy: boolean;
  blocked: boolean;
  draftCount: number;
  hasSessions: boolean;
  undoCount: number;
  canSave: boolean;
  zipRequired: boolean;
  zipBlocked: boolean;
  liveLink: LiveLinkState;
  canLiveLink: boolean;
  promotedFromBundle: boolean;
  editorWide: boolean;
  hasRecovery: boolean;
  hasResourceBack: boolean;
}

export interface WorkspaceShellCommands {
  undo: () => void;
  save: () => void;
  downloadZip: () => void;
  close: () => void;
  setLiveLink: (state: LiveLinkState) => void;
  openDrafts: () => void;
  backToScript: () => void;
  openProject: () => void;
  createProject: () => void;
  createFromBundle: () => void;
  openBrowserInPlace: () => void;
  openBrowserFolder: () => void;
  openBrowserZip: () => void;
  createBrowserByName: (name: string) => void;
}

export interface WorkspaceShellBridge {
  panel: WorkspacePanel;
  onPanelChange: (panel: WorkspacePanel) => void;
  externalOpen?: WorkspaceShellExternalOpen | null;
  onStateChange?: ((state: WorkspaceShellState) => void) | undefined;
  commandRef?: MutableRefObject<WorkspaceShellCommands | null>;
}

export function ProjectWorkspace({ transport, onBack, shell }: {
  transport: HostTransport;
  onBack: () => void;
  shell?: WorkspaceShellBridge;
}) {
  const desktop = transport.mode === "desktop";
  const folderInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const active = useRef(false);
  const operationRevision = useRef(0);
  const workspace = useRef<HTMLElement>(null);
  const conflictHeading = useRef<HTMLHeadingElement>(null);
  const canvasPointer = useRef<number | null>(null);
  const lastExternalOpenId = useRef<number>(0);
  const [project, setProject] = useState<OpenProject | null>(null);
  const [promotedFromBundle, setPromotedFromBundle] = useState(false);
  const [closeCleanup, setCloseCleanup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localPanel, setLocalPanel] = useState<WorkspacePanel>("edit");
  const panel = shell ? shell.panel : localPanel;
  const setPanel = shell ? shell.onPanelChange : setLocalPanel;
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [liveLink, setLiveLink] = useState<LiveLinkState>("off");
  const [registrySelection, setRegistrySelection] = useState<FaceplateRegistrySelection | null>(null);
  const editorWide = useSyncExternalStore(observeEditorWidth, isEditorWide, () => false);
  const [book] = useState(() => new ScriptDraftBook());
  const [language] = useState(() => new LanguageSession(book));
  const [resource, setResource] = useState<{ jump: ResourceJump; back?: Location }>();
  // A boundary jump belongs to this editor visit. Script jumps keep their return location.
  if (resource && !resource.back && (panel !== "edit" || !editorWide || !project || resource.jump.viewPath !== project.selected ||
      project.refresh || project.uncertain || project.recovery || project.preview.status !== "ready")) {
    setResource(undefined);
  }
  const languageBundle = project?.preview.status === "ready" ? project.preview.bundle : undefined;
  useLayoutEffect(() => language.start(), [language]);
  useLayoutEffect(() => language.update(languageBundle), [language, languageBundle]);
  const [moduleKey, selectModule] = useState("");
  const [expanded, setExpanded] = useState("");
  const [destination, setDestination] = useState<Destination | null>(null);
  const draftButton = useRef<HTMLButtonElement>(null);
  const expandButton = useRef<HTMLElement | null>(null);
  // Only subscribe the canvas to changes in the list of drafts, never to the script text.
  const draftLabels = useSyncExternalStore(book.subscribe, book.pendingLabels, () => []);
  const draftCount = draftLabels.length;
  const hasSessions = useSyncExternalStore(book.subscribe, () => book.all().length > 0, () => false);
  const dirty = Boolean(project?.changes.length);
  const unsaved = dirty || draftCount > 0;
  const blocked = busy || Boolean(project?.review || project?.refresh || project?.uncertain);
  const zipBlocked = busy || Boolean(project?.review || project?.refresh || project?.recovery);
  const zipRequired = !desktop && Boolean(project?.snapshot.save && project.changes.some(({ bytes }) => bytes === null));

  const review = project?.review;
  useEffect(() => { if (review) conflictHeading.current?.focus(); }, [review]);

  useEffect(() => {
    if (!desktop) return;
    let activeRegistry = true;
    void getFaceplateRegistry(transport).then(
      (selection) => { if (activeRegistry) setRegistrySelection(selection); },
      () => undefined,
    );
    return () => { activeRegistry = false; };
  }, [desktop, transport]);

  const syncDrafts = desktop && (!shell || Boolean(project));
  useEffect(() => {
    if (!syncDrafts) return;
    void transport.request("host.editor.dirty", { drafts: draftLabels })
      .catch((cause: unknown) => setError(errorMessage(cause)));
  }, [syncDrafts, transport, draftLabels]);

  useEffect(() => {
    if (desktop || !unsaved) return;
    function beforeUnload(event: BeforeUnloadEvent): void {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [desktop, unsaved]);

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
    return canvasPointer.current !== null || Boolean(focused?.closest(".script-code, .script-dialog")) ||
      Boolean(focused && workspace.current?.contains(focused)
      && focused.matches("textarea, select, [contenteditable=true], input:not([type=button],[type=checkbox],[type=radio],[type=submit])"));
  }

  const refresh = useEffectEvent(async (cancelled: () => boolean) => {
    if (!project?.snapshot.reload || project.recovery || blocked || active.current || interacting()) return;
    const revision = operationRevision.current;
    const next = await project.snapshot.reload();
    if (!next || cancelled() || revision !== operationRevision.current || active.current || interacting()) return;
    run(() => applyExternal(project, next));
  });

  const receiveLiveBatch = useEffectEvent((value: unknown) => {
    const request = readLiveBatch(value);
    if (!request) return;
    const { id, sessionId, dryRun, batch, expiresAt } = request;
    const checkDeadline = () => {
      if (Date.now() >= expiresAt) {
        throw new HostError("live_request_expired", "The editor did not finish planning this edit in time.");
      }
    };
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
        checkDeadline();
        if (await snapshot.reload?.()) {
          await fail("project_changed", "Wait for the editor to reload the changes on disk.");
          return;
        }
        const plan = await planLiveProjectEdit(snapshot, project.changes, bundle, batch);
        const ok = !plan.diagnostics.some(({ severity }) => severity === "error");
        checkDeadline();
        if (ok && !dryRun && plan.edits.length) {
          const selected = plan.selected === undefined ? project.selected : plan.selected;
          await applyEdit(project, plan.edits, selected, undefined, { checkDeadline });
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
    if (!project?.snapshot.reload || project.recovery || project.review || project.refresh || project.uncertain) return;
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

  // The host's applied-change warning, the script draft list and IndexedDB are
  // independent. A failed operation must not prevent the others from settling.
  async function cleanupProject(current: OpenProject): Promise<OpenProject> {
    if (!current.cleanup) return current;
    const remaining = { ...current.cleanup };
    const failures: string[] = [];
    if (remaining.dirty !== undefined) {
      try {
        await setNativeDirty(remaining.dirty);
        delete remaining.dirty;
      } catch (cause) {
        failures.push(errorMessage(cause));
      }
    }
    if (remaining.draftId) {
      try {
        await clearProjectRecovery(current.snapshot.recoveryKey, remaining.draftId);
        delete remaining.draftId;
      } catch (cause) {
        failures.push(errorMessage(cause));
      }
    }
    if (failures.length) setError(failures.join(" "));
    return { ...current, cleanup: failures.length ? remaining : undefined };
  }

  async function recoveryId(current: OpenProject) {
    if (current.draftId || !current.cleanup?.draftId) return current.draftId;
    // A previous cleanup could have finished despite a lost acknowledgement.
    // Only the old ID or an empty slot can be replaced. The write checks again.
    return await readProjectRecovery(current.snapshot.recoveryKey) ? current.cleanup.draftId : null;
  }

  function run(action: () => Promise<unknown>): void {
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

  function open(
    choose: () => Promise<ProjectSnapshot | null>,
    initialPanel: WorkspacePanel = "edit",
    fromBundle = false,
  ): void {
    run(async () => {
      const snapshot = await choose();
      if (!snapshot) return;
      const rendered = await preview(snapshot);
      const opened: OpenProject = {
        snapshot, changes: [], draftId: null, preview: rendered, recovery: null, selected: null, undo: [],
        creationReport: snapshot.workspaceAdjustments,
      };
      setResource(undefined);
      setPanel(initialPanel);
      setLiveLink("off");
      setPromotedFromBundle(fromBundle);
      setProject(opened);
      const draft = await readProjectRecovery(snapshot.recoveryKey);
      if (!draft) return;
      const state = await projectRecoveryState(snapshot, draft);
      if (state === "saved") {
        setMessage("Project saved.");
        setProject(await cleanupProject({ ...opened, cleanup: { draftId: draft.id, dirty: false } }));
      } else setProject({ ...opened, recovery: { state, draft } });
    });
  }

  const externalOpen = shell?.externalOpen;
  useEffect(() => {
    if (!externalOpen || externalOpen.id === lastExternalOpenId.current) return;
    lastExternalOpenId.current = externalOpen.id;
    open(externalOpen.action, externalOpen.initialPanel ?? "edit", Boolean(externalOpen.promotedFromBundle));
  });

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
    checks?: EditChecks,
  ): Promise<OpenProject> {
    const rendered = await preview(current.snapshot, changes);
    if (rendered.status === "error") throw new Error(rendered.errors.join("\n"));
    if (rendered.status !== "ready") throw new Error("The project preview is unavailable. Your changes are intact.");
    await checks?.beforeCommit?.(rendered.bundle);
    checks?.checkDeadline?.();
    let draftId: string | null = null;
    if (changes.length > 0) {
      const reserveCloseWarning = current.draftId === null || current.cleanup?.dirty === true;
      if (reserveCloseWarning) await setNativeDirty(true);
      try {
        const id = await recoveryId(current);
        checks?.checkDeadline?.();
        const draft = await writeProjectRecovery(current.snapshot.recoveryKey, {
          versions: projectVersions(current.snapshot), changes,
        }, id);
        draftId = draft.id;
      } catch (error) {
        if (current.draftId === null) await setNativeDirty(false);
        throw error;
      }
    } else if (current.draftId) {
      await clearProjectRecovery(current.snapshot.recoveryKey, current.draftId);
    }
    onPublished?.(rendered);
    const updated = await cleanupProject({
      ...current, changes, draftId, preview: rendered, selected, undo,
      cleanup: !changes.length && current.draftId ? { dirty: false } : undefined,
    });
    setProject(updated);
    return updated;
  }

  async function applyEdit(current: OpenProject, edits: readonly ProjectChange[], selected = current.selected,
    onPublished?: (preview: ProjectPreview) => void, checks?: EditChecks): Promise<OpenProject> {
    if (!edits.length) return current;
    const changes = await mergeProjectChanges(current.snapshot, current.changes, edits);
    const inverse = await invertProjectChanges(current.snapshot, current.changes, edits);
    const undo = [...current.undo.slice(-49), { changes: inverse, selected: current.selected }];
    return publishChanges(current, changes, selected, undo, onPublished, checks);
  }

  async function adoptSnapshot(accepted: OpenProject, notice: string): Promise<OpenProject | undefined> {
    // The host has retired the old session. Publish the new ID and retire the old
    // projection before any read, including the metadata read outside readBundle.
    if (panel === "export") setPanel("edit");
    let waiting: OpenProject = { ...accepted, refresh: notice, preview: { status: "error", errors: [] } };
    setProject(waiting);
    setMessage(notice);
    let rendered: ProjectPreview;
    try {
      // Refresh may promote a different disk revision after a failed reopen
      // preview. A previous Restore decision is valid only for its own revision.
      if (accepted.recovery) {
        const { draft } = accepted.recovery;
        const state = await projectRecoveryState(accepted.snapshot, draft);
        if (state === "saved") {
          notice = "Project saved.";
          setMessage(notice);
          waiting = { ...waiting, recovery: null, cleanup: { draftId: draft.id, dirty: false } };
        } else {
          waiting = { ...waiting, recovery: { state, draft }, undo: [] };
        }
      }
      rendered = await preview(accepted.snapshot, accepted.changes);
    } catch (cause) {
      rendered = { status: "error", errors: [errorMessage(cause)] };
    }
    const updated = await cleanupProject({
      ...waiting, preview: rendered, refresh: rendered.status === "ready" ? undefined : notice,
    });
    setProject(updated);
    return rendered.status === "ready" ? updated : undefined;
  }

  function refreshPreview(current: OpenProject) {
    run(async () => {
      const disk = await current.snapshot.checkFresh?.();
      if (disk) {
        try {
          return await applyExternal(current, disk);
        } catch (cause) {
          if (hostErrorCode(cause) !== "project_changed" || !current.snapshot.nativeSessionId) throw cause;
          requireReopen(current, "reconcile");
          return;
        }
      }
      const snapshot = current.snapshot.resetPreviewCache?.(current.changes) ?? current.snapshot;
      return adoptSnapshot({ ...current, snapshot }, current.refresh!);
    });
  }

  function requireReopen(current: OpenProject, action: ReopenReason, pending?: StoredProjectRecovery) {
    // Neither the old ID nor the candidate ID is known to be live. Preserve the exact
    // pending recovery record, including the rebase written before a lost acceptance.
    const draft = pending ?? current.uncertain?.draft ?? current.recovery?.draft ?? (current.draftId ? {
      id: current.draftId, versions: projectVersions(current.snapshot), changes: current.changes,
    } : null);
    setDestination(null);
    setLiveLink("off");
    setProject({
      ...current, uncertain: { action, draft }, review: undefined, refresh: undefined, recovery: null,
      preview: { status: "error", errors: [] },
    });
  }

  async function pickSameProject(current: OpenProject) {
    const snapshot = await (desktop ? pickNativeProject(transport) : pickBrowserProject());
    if (snapshot && snapshot.recoveryKey !== current.snapshot.recoveryKey) {
      await snapshot.close?.();
      throw new Error("Choose the same project folder. Your draft is still intact.");
    }
    return snapshot;
  }

  function reopen(current: OpenProject) {
    const pending = current.uncertain;
    if (!pending) return;
    run(async () => {
      const snapshot = await pickSameProject(current);
      if (!snapshot) return;
      const { draft } = pending;
      await adoptSnapshot({
        ...current, snapshot, changes: [], draftId: null, uncertain: undefined,
        undo: draft && pending.action === "save" ? current.undo : [],
        recovery: draft && { state: "conflict", draft },
        cleanup: { ...current.cleanup, dirty: false },
      }, "Project reopened.");
    });
  }

  async function applyExternal(current: OpenProject, next: ProjectSnapshot, choices?: ConflictChoices): Promise<OpenProject | undefined> {
    // A changed screen can make its previous native version unreadable before
    // the first preview. Without local edits, adopt the fresh disk directly.
    const replace = Boolean(current.refresh && !current.changes.length);
    const rebased = replace ? { changes: [], conflicts: [], external: [], externalPaths: [] }
      : await rebaseProjectChanges(current.snapshot, next, current.changes, choices);
    if (rebased.conflicts.length) {
      setProject({ ...current, review: { snapshot: next, conflicts: rebased.conflicts, revision: operationRevision.current } });
      if (current.review && !choices) setMessage("The files changed again. Review the latest versions before continuing.");
      return;
    }
    const undo = replace ? [] : await rebaseUndo(current, next, rebased, choices);
    let draftId = current.draftId;
    let pending: StoredProjectRecovery | undefined;
    if (rebased.changes.length) {
      pending = await writeProjectRecovery(next.recoveryKey,
        { versions: projectVersions(next), changes: rebased.changes }, await recoveryId(current));
      draftId = pending.id;
    }
    let snapshot: ProjectSnapshot;
    try {
      snapshot = await next.acceptReload?.(rebased.changes) ?? next;
    } catch (cause) {
      if (lostSession(current.snapshot, cause)) {
        requireReopen(current, "reload", pending);
        return;
      }
      if (draftId && draftId !== current.draftId) {
        try {
          const draft = await writeProjectRecovery(current.snapshot.recoveryKey,
            { versions: projectVersions(current.snapshot), changes: current.changes }, draftId);
          draftId = draft.id;
        } catch (rollbackFailure) {
          // The candidate recovery record may be the only durable copy. Do not
          // keep editing against the previous ID after its restoration failed.
          requireReopen(current, "reconcile", pending);
          throw rollbackFailure;
        }
      }
      setProject({ ...current, draftId, review: undefined });
      const code = hostErrorCode(cause);
      if (code !== "editor_reload_stale") throw cause;
      setMessage("The project changed again. Checking the latest disk version.");
      return;
    }
    return adoptSnapshot({
      ...current, snapshot, changes: rebased.changes, draftId: rebased.changes.length ? draftId : null,
      undo, external: rebased, review: undefined,
      cleanup: rebased.changes.length ? { dirty: true } : draftId ? { dirty: false, draftId } : current.cleanup,
    }, undo.length < current.undo.length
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
      const latest = current.snapshot.checkFresh ? await current.snapshot.checkFresh() : await current.snapshot.reload?.();
      if (!latest) {
        setProject({ ...current, review: undefined });
        return;
      }
      await applyExternal(current, latest, sameProjectFiles(latest, snapshot) ? choices : undefined);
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
    onDone?: () => void,
  ): void {
    run(async () => {
      const bundle = current.preview.status === "ready" ? current.preview.bundle : undefined;
      const edits = await planProjectScreenEdits(projectEntries(current.snapshot, current.changes), screen, viewPath, operations, bundle);
      await applyEdit(current, edits, viewPath);
      onDone?.();
    });
  }
  function embedAndEditScreen(
    current: OpenProject,
    target: { screen: ScreenView; viewPath: string },
    option: RegistryFaceplateOption,
    buildOperations: (embedded: EmbeddedRegistryFaceplateResult) => readonly ScreenEditOperation[],
    onDone?: () => void,
  ): void {
    run(async () => {
      const pkg = await readRegistryFaceplatePackage(transport, option.registryId, option.containedType, option.contentHash);
      const baseEntries = projectEntries(current.snapshot, current.changes);
      const embedded = await planEmbedRegistryFaceplate(baseEntries, pkg);
      const merged = await mergeProjectChanges(current.snapshot, current.changes, embedded.changes);
      const nextEntries = projectEntries(current.snapshot, merged);
      const nextPreview = await preview(current.snapshot, merged);
      if (nextPreview.status !== "ready") {
        throw new Error(nextPreview.status === "error" ? nextPreview.errors.join("\n") : "The project preview is unavailable.");
      }
      const operations = buildOperations(embedded);
      const screenEdits = await planProjectScreenEdits(nextEntries, target.screen, target.viewPath, operations, nextPreview.bundle);
      const combined = new Map<string, ProjectChange>();
      for (const change of embedded.changes) combined.set(change.path, change);
      for (const change of screenEdits) combined.set(change.path, change);
      await applyEdit(current, [...combined.values()], target.viewPath);
      onDone?.();
    });
  }
  function pickRegistry(): void {
    run(async () => {
      setRegistrySelection(await pickFaceplateRegistry(transport));
    });
  }
  function editGlobalScript(
    current: OpenProject, operation: GlobalScriptOperation,
    done: (notices: readonly { message: string; path?: string }[]) => void,
  ): void {
    run(async () => {
      if (book.dirty().length) throw new Error("Resolve unapplied scripts before changing module references.");
      if (await freshProject(current) !== current) throw new Error("Files changed on disk. Review them before retrying this action.");
      const before = current.preview.status === "ready" ? current.preview.bundle.scriptCatalog : undefined;
      const result = await planProjectGlobalScriptEdit(projectEntries(current.snapshot, current.changes), operation);
      const beforeCommit = async () => {
        if (await current.snapshot.checkFresh?.() || book.dirty().length) {
          throw new Error("The project changed. Review the current scripts before retrying this action.");
        }
      };
      await applyEdit(current, result.edits, current.selected, (rendered) => {
        if (before && rendered.status === "ready" && operation.op !== "deleteGlobalScript") {
          recordAuthoredGlobalScript(current.snapshot.recoveryKey, result.sources, before, rendered.bundle.scriptCatalog, operation);
        }
      }, { beforeCommit });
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
      setProject({ ...current, changes, draftId: id, preview: rendered, recovery: null, cleanup: undefined });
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

  async function freshProject(current: OpenProject): Promise<OpenProject> {
    const disk = await current.snapshot.checkFresh?.();
    if (!disk) return current;
    const updated = await applyExternal(current, disk);
    if (!updated) throw new Error("Return to the workspace to review the disk changes. Your script is still in memory.");
    return updated;
  }

  async function submitScript(current: OpenProject, submitted: ScriptDraft, replacement?: ScreenEditOperation) {
    try {
      const base = await freshProject(current);
      if (base.preview.status !== "ready") throw new Error("The project could not be read.");
      const bundle = base.preview.bundle;
      const seed = await currentSeed(base, bundle, submitted);
      if (seed.readOnly || seed.version !== submitted.version || submitted.conflict) {
        book.open(seed);
        throw new Error("The script or its binding changed. Compare the current source with your draft before applying.");
      }
      book.assertCreateAvailable(submitted);
      const plan = await planSubmission(base, bundle, submitted, replacement);
      const beforeCommit = async (candidate: OpenedBundle) => {
        plan.validatePreview?.(candidate);
        // Planning and rebuilding the preview can outlive the version checked at Ctrl+Enter.
        if (await base.snapshot.checkFresh?.()) {
          throw new Error("The project changed while checking this edit. Your draft is intact. Retry to review the changes.");
        }
        book.assertCreateAvailable(submitted);
      };
      const updated = await applyEdit(base, plan.changes, base.selected, undefined, { beforeCommit });
      if (updated.preview.status !== "ready") throw new Error("The project could not be read.");
      const accepted = book.accept(submitted, plan.published(updated.preview.bundle), plan.message);
      if (submitted.target.kind === "new") {
        selectModule(key => key === submitted.id || key === "" ? accepted.id : key);
      }
      return updated;
    } catch (cause) {
      book.fail(submitted, errorMessage(cause));
      // The active draft or the resolver owns the error. A second workspace alert
      // would outlive the failed revision when the engineer continues typing.
      return null;
    }
  }

  function collapse() {
    setExpanded("");
    const previous = expandButton.current;
    requestAnimationFrame(() => {
      if (previous?.isConnected) previous.focus();
      if (!previous?.isConnected || document.activeElement !== previous) draftButton.current?.focus();
    });
  }

  function showDraft(draft: ScriptDraft) {
    setDestination(null);
    if (draft.target.kind === "new" || draft.target.kind === "global") {
      setExpanded("");
      selectModule(draft.id);
      setPanel("scripts");
    } else {
      expandButton.current = draftButton.current;
      setExpanded(draft.id);
    }
  }

  function openDocument(id: string) {
    setResource(undefined);
    const draft = book.get(id);
    if (draft) showDraft(draft);
    else {
      setExpanded("");
      selectModule(id);
      setPanel("scripts");
    }
  }

  function discardScript(draft: ScriptDraft, confirm = true) {
    if (confirm && draft.dirty && !window.confirm(`Discard your unapplied edits to ${draft.label}?`)) return;
    if (draft.target.kind === "new" && moduleKey === draft.id) selectModule("");
    book.discard(draft.id);
  }

  async function save(current: OpenProject) {
    if (!current.snapshot.save) throw new Error("This project needs to be downloaded as a ZIP.");
    let snapshot: ProjectSnapshot;
    try {
      snapshot = await current.snapshot.save(current.changes);
    } catch (cause) {
      if (lostSession(current.snapshot, cause)) requireReopen(current, "save");
      throw cause;
    }
    await adoptSnapshot({
      ...current, snapshot, changes: [], draftId: null, recovery: null,
      cleanup: current.draftId ? { dirty: false, draftId: current.draftId } : current.cleanup,
    }, "Project saved.");
  }

  async function resetCloseWarning() {
    setCloseCleanup(true);
    await transport.request("host.editor.dirty", { dirty: false, drafts: [] });
    setCloseCleanup(false);
  }

  function finish(target: Destination, action?: "discard" | "apply") {
    if (target === "list" || busy) return;
    if (target === "zip" && zipBlocked || blocked && (target === "save" || action === "apply")) return;
    const pending = book.dirty();
    // Applying a draft requires a verified session. The browser can still export
    // the applied overlay without resolving or discarding in-memory scripts.
    const appliedOnly = target === "zip" && Boolean(project?.uncertain) && pending.length > 0;
    if (pending.length && !action && !appliedOnly) {
      setError("");
      setDestination(target);
      return;
    }
    if (action === "discard" && !window.confirm("Discard all listed script drafts? This cannot be undone.")) return;
    run(async () => {
      let current = project;
      if (action === "apply" && current) {
        for (const draft of pending) {
          if (draft.revision !== book.get(draft.id)?.revision) throw new Error("A draft changed. Review the latest edits.");
          const updated = await submitScript(current, draft);
          if (!updated) return;
          current = updated;
        }
        if (book.dirty().length) throw new Error("There are newer edits. Resolve them before continuing.");
      }
      if (target === "close" || target === "back") {
        let closing = current;
        if (desktop && current?.uncertain) {
          if (!window.confirm("Reopen the same folder to close its desktop session and keep the recovery copy?")) return;
          const snapshot = await pickSameProject(current);
          if (!snapshot) return;
          closing = { ...current, snapshot };
          setProject(closing);
        } else if (current?.changes.length && !window.confirm(closeWarning(current.snapshot))) return;
        try {
          await closing?.snapshot.close?.();
        } catch (cause) {
          if (closing && lostSession(closing.snapshot, cause)) requireReopen(closing, "close");
          throw cause;
        }
        setLiveLink("off");
        setPromotedFromBundle(false);
        setExpanded("");
        selectModule("");
        setProject(null);
        book.reset();
        if (desktop) await resetCloseWarning();
        if (target === "back") onBack();
      } else if (current) {
        if (target === "zip") {
          const name = current.preview.status === "ready" ? current.preview.bundle.manifest.name : current.snapshot.name;
          await downloadProjectZip({ ...current.snapshot, name }, current.changes);
          setMessage(appliedOnly ? "The ZIP contains only applied changes. Unapplied scripts remain in memory."
            : "ZIP download requested. Check your downloads before closing.");
        } else {
          await save(current);
        }
        if (action === "discard") {
          for (const draft of pending) {
            if (book.get(draft.id)?.revision === draft.revision) discardScript(draft, false);
          }
        }
      }
      setDestination(null);
    });
  }

  const scripts: ScriptWorkspace = {
    book, busy: blocked, selected: moduleKey, select: selectModule, expanded,
    expand(id) {
      expandButton.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setExpanded(id);
    },
    apply(draft, replacement) {
      if (!blocked && project && !project.recovery) run(() => submitScript(project, draft, replacement));
    },
    discard: draft => { if (!busy) discardScript(draft); },
    save() {
      if (!blocked && project && !project.recovery && !destination) {
        finish(project.snapshot.save && !zipRequired ? "save" : "zip");
      }
    },
  };

  function changeLiveLink(state: LiveLinkState): void {
    run(async () => {
      const { state: updated } = await transport.request<{ state: LiveLinkState }>("host.editor.setLiveLink",
        { sessionId: project?.snapshot.nativeSessionId, state });
      setLiveLink(updated);
    });
  }

  const projectName = project?.preview.status === "ready" ? project.preview.bundle.manifest.name : project?.snapshot.name;
  const returnLocation = resource?.back;
  const hasResourceBack = Boolean(returnLocation && book.get(returnLocation.id));
  const hasShell = Boolean(shell);
  const publishShellState = useEffectEvent((state: WorkspaceShellState) => {
    shell?.onStateChange?.(state);
  });
  useEffect(() => {
    if (!hasShell) return;
    publishShellState({
      hasProject: Boolean(project),
      projectName: projectName ?? null,
      dirty,
      unsaved,
      busy,
      blocked,
      draftCount,
      hasSessions,
      undoCount: project?.undo.length ?? 0,
      canSave: project?.snapshot.save !== undefined,
      zipRequired,
      zipBlocked,
      liveLink,
      canLiveLink: Boolean(desktop && project?.snapshot.nativeSessionId),
      promotedFromBundle,
      editorWide,
      hasRecovery: Boolean(project?.recovery),
      hasResourceBack,
    });
  }, [
    hasShell, project, projectName, dirty, unsaved, busy, blocked, draftCount, hasSessions,
    zipRequired, zipBlocked, liveLink, desktop, promotedFromBundle, editorWide, hasResourceBack,
  ]);
  if (shell?.commandRef) {
    shell.commandRef.current = {
      undo: () => { if (project) undoLast(project); },
      save: () => finish("save"),
      downloadZip: () => finish("zip"),
      close: () => finish("close"),
      setLiveLink: changeLiveLink,
      openDrafts: () => { setError(""); setDestination("list"); },
      backToScript: () => {
        if (!returnLocation) return;
        language.reveal(returnLocation);
        openDocument(returnLocation.id);
      },
      openProject: () => open(() => pickNativeProject(transport)),
      createProject: () => open(() => createNativeProject(transport)),
      createFromBundle: () => open(() => createNativeProject(transport, true)),
      openBrowserInPlace: () => open(pickBrowserProject),
      openBrowserFolder: () => folderInput.current?.click(),
      openBrowserZip: () => zipInput.current?.click(),
      createBrowserByName: (name) => open(() => createBrowserProject(name)),
    };
  }
  const activeRegistry = registrySelection?.registry ?? null;
  const registryFaceplates: RegistryFaceplateOption[] = (() => {
    if (!activeRegistry) return [];
    const grouped = new Map<string, FaceplateRegistryEntry[]>();
    for (const entry of activeRegistry.entries) {
      const list = grouped.get(entry.containedType);
      if (list) list.push(entry);
      else grouped.set(entry.containedType, [entry]);
    }
    const options: RegistryFaceplateOption[] = [];
    for (const [containedType, list] of grouped) {
      const chosen = list.length === 1 ? list[0] : list.find((item) => item.preferred);
      if (!chosen) continue;
      options.push({
        registryId: activeRegistry.registryId,
        containedType,
        contentHash: chosen.contentHash,
        label: `${chosen.type} ${chosen.version}`,
      });
    }
    return options.sort((left, right) => left.label.localeCompare(right.label));
  })();

  return (
    <LanguageHost.Provider value={{ session: language, open: openDocument, openResource(draft, target, back) {
      if (!languageBundle || !project || blocked) return false;
      const jump = resourceJump(languageBundle, draft, target);
      if (!jump || (jump.panel === "edit" && !editorWide)) return false;
      setExpanded("");
      setPanel(jump.panel);
      if (jump.viewPath) setProject({ ...project, selected: jump.viewPath });
      setResource({ jump, back });
      return true;
    } }}>
    <ScriptContext.Provider value={scripts}>
    <section ref={workspace} aria-labelledby={shell ? undefined : "editor-heading"} aria-label={shell ? (projectName ?? "Screen editor") : undefined}
      className={shell ? "project-workspace project-workspace--embedded" : "project-workspace"} onPointerDownCapture={(event) => {
      if (event.target instanceof Element && event.target.closest(".project-canvas")) canvasPointer.current = event.pointerId;
    }} onKeyDown={(event) => {
      if (!project || event.defaultPrevented || (!event.ctrlKey && !event.metaKey) || event.shiftKey) return;
      if (event.key.toLowerCase() === "s") {
        event.preventDefault();
        scripts.save();
        return;
      }
      if (blocked || event.key.toLowerCase() !== "z" ||
          (event.target instanceof Element && event.target.closest(".script-code, .script-dialog, [contenteditable=true]")) ||
          event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (project.undo.length) {
        event.preventDefault();
        undoLast(project);
      }
    }}>
      {!shell && (
      <div className="project-studio-bar">
        <div className="project-studio-bar__left">
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => finish("back")}>
            <ArrowLeftIcon size={14} />
            Back to viewer
          </button>
          <h2 id="editor-heading">{project ? projectName : "Screen editor"}</h2>
          {returnLocation && hasResourceBack && <button type="button" className="btn-secondary"
            disabled={busy} onClick={() => {
              language.reveal(returnLocation);
              openDocument(returnLocation.id);
            }}>Back to script</button>}
          {project && dirty && <span className="project-unsaved" role="status">Unsaved changes</span>}
          {project && hasSessions && (
            <button type="button" ref={draftButton} className="btn-secondary" disabled={busy}
              title="Review scripts held in memory" onClick={() => { setError(""); setDestination("list"); }}>
              Script drafts ({draftCount})
            </button>
          )}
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
                <button type="button" disabled={blocked || zipRequired || Boolean(project.recovery)} onClick={() => finish("save")}>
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
                  <button type="button" className="btn-secondary" disabled={blocked} onClick={() => changeLiveLink(liveLink === "on" ? "paused" : "on")}>
                    {liveLink === "on" ? "Pause live link" : "Resume live link"}
                  </button>
                  <button type="button" className="btn-secondary" disabled={blocked} onClick={() => changeLiveLink("off")}>Disable live link</button>
                </>
              ))}
              {!desktop && (
                <button type="button" className="btn-secondary" disabled={zipBlocked}
                  onClick={() => finish("zip")}>
                  <DownloadIcon size={14} />
                  Download project ZIP
                </button>
              )}
              <button type="button" className="btn-ghost" disabled={busy} onClick={() => finish("close")}>
                Close project
              </button>
            </div>
          </>
        )}
      </div>
      )}
      {project ? (
        <>
          {project.cleanup && !busy && !project.uncertain && (
            <div className="project-recovery" role="alert">
              {project.cleanup.draftId && <p>The previous recovery copy could not be removed.</p>}
              {project.cleanup.dirty !== undefined && <p>The desktop close warning could not be updated.</p>}
              <button type="button" disabled={Boolean(project.review)} onClick={() => run(async () => {
                setProject(await cleanupProject(project));
              })}>Retry cleanup</button>
            </div>
          )}
          {project.uncertain && (
            <div className="project-recovery" role="alert">
              <p>{project.uncertain.action === "reconcile" ? "The previous files are no longer available."
                : `The desktop app did not confirm the ${project.uncertain.action}.`} Reopen the same project
                folder to check what reached disk before editing again.</p>
              {!desktop && draftCount > 0 && <p>Downloading a ZIP keeps only applied changes. Unapplied scripts remain in memory.</p>}
              <button type="button" disabled={busy} onClick={() => reopen(project)}>Reopen project</button>
            </div>
          )}
          {project.refresh && !busy && !project.review && (
            <div className="project-recovery" role="alert">
              <p>{project.refresh} The preview is unavailable. Refresh it before editing.</p>
              {project.preview.status === "error" && <p>{project.preview.errors.join(" ")}</p>}
              <button type="button" onClick={() => refreshPreview(project)}>Refresh preview</button>
            </div>
          )}
          {project.review && (
            <form key={project.review.revision} className="project-recovery" aria-labelledby="agent-conflict-heading"
              onSubmit={(event) => resolveExternal(event, project)}>
              <h3 ref={conflictHeading} id="agent-conflict-heading" tabIndex={-1}>Resolve changes on disk</h3>
              <p>Choose which version to keep for each conflict.</p>
              {project.review.conflicts.map(({ id, label, scope }, index) => (
                <fieldset key={id} disabled={busy}>
                  <legend>{label}</legend>
                  {scope === "package" && (
                    <p>Keep my edit discards all disk edits to this screen and its associated files on save.
                      Keep disk version discards all your edits to this screen and its associated files.</p>
                  )}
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
          {panel === "edit" && !project.recovery && !project.refresh && !project.uncertain &&
            !!project.creationReport?.length && (
              <div className="project-actions project-recovery">
                <span>Import moved {project.creationReport.length} {project.creationReport.length === 1 ? "object" : "objects"} into the workspace.</span>
                <button type="button" className="btn-secondary" disabled={blocked}
                  onClick={() => setPanel("problems")}>Review adjustments</button>
              </div>
            )}
          {!project.snapshot.checkFresh && hasSessions && (panel === "edit" || panel === "scripts") && (
            <p className="muted project-snapshot-note">This project is a snapshot. Changes to the original files cannot be detected.</p>
          )}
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
                  <button type="button" disabled={blocked} onClick={() => restoreDraft(project)}>Restore draft</button>
                )}
                <button type="button" disabled={blocked} onClick={() => discardDraft(project)}>Discard draft</button>
              </div>
            </div>
          )}
          {project.refresh || project.uncertain ? null : panel === "scripts" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectGlobalScripts snapshot={project.snapshot} changes={project.changes} busy={blocked}
              onApply={(operation, done) => editGlobalScript(project, operation, done)} />
          ) : panel === "tags" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectInternalTags resourceJump={resource?.jump} snapshot={project.snapshot} changes={project.changes} busy={blocked}
              onApply={(operation, done) => editInternalTags(project, operation, done)} />
          ) : panel === "problems" && project.preview.status === "ready" && !project.recovery ? (
            <>
              {shell && <BundleSummary bundle={project.preview.bundle} />}
              <ProjectProblems bundle={project.preview.bundle} adjustments={project.creationReport}
                onShowBoundary={blocked || !editorWide ? undefined : (viewPath, item) => {
                  setExpanded("");
                  setProject({ ...project, selected: viewPath });
                  setResource({ jump: { panel: "edit", viewPath, object: item } });
                  setPanel("edit");
                }} />
            </>
          ) : panel === "export" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectImportPanel transport={transport} bundle={project.preview.bundle} snapshot={project.snapshot}
              unsaved={unsaved} busy={blocked} run={run} />
          ) : editorWide && panel === "edit" && project.preview.status === "ready" && !project.recovery ? (
            <ProjectScreenEditor resourceJump={resource?.jump} bundle={project.preview.bundle} draftViews={project.preview.draftViews ?? emptyDraftViews}
              selected={project.selected} disabled={blocked} external={project.external?.external}
              registryFaceplates={registryFaceplates}
              registryName={activeRegistry?.name ?? null}
              onPickRegistry={desktop ? pickRegistry : undefined}
              onSelect={(selected) => setProject({ ...project, selected })}
              onScreenCommand={(command, onDone) => changeScreen(project, command, onDone)}
              onEdit={({ screen, viewPath }, operations, onDone) => editScreen(project, screen, viewPath, operations, onDone)}
              onPlaceRegistryFaceplate={(target, option, name, layer, point: RenderPoint, exact, onDone) => {
                embedAndEditScreen(project, target, option, (embedded) => {
                  const ops: ScreenEditOperation[] = target.screen.root.children.length ? [] : [{ op: "createLayer", index: 0 }];
                  ops.push(registryPlacement(embedded, name, layer, point, exact ? null : authoredSize(target.screen)));
                  return ops;
                }, onDone);
              }}
              onSetFaceplateType={(target, object, token, registryOption) => {
                if (registryOption) {
                  embedAndEditScreen(project, target, registryOption, (embedded) => [
                    { op: "setTypedProperty", ...object.target, path: ["ContainedType"], value: embedded.token },
                  ]);
                } else {
                  editScreen(project, target.screen, target.viewPath, [
                    { op: "setTypedProperty", ...object.target, path: ["ContainedType"], value: token },
                  ]);
                }
              }}
              onPreviewSeries={({ screen, viewPath }, operation) => previewProjectScreenSeries(
                projectEntries(project.snapshot, project.changes), screen, viewPath, operation,
                project.preview.status === "ready" ? project.preview.bundle : undefined)} />
          ) : <>
            {!editorWide && <p className="muted">Widen the window to edit screens.</p>}
            <BundleView state={project.preview} projectScriptKey={project.snapshot.recoveryKey}
              showSummary={!shell} showReport={!shell} />
          </>}
        </>
      ) : closeCleanup ? (
        <div className="project-recovery" role="alert">
          <p>Project closed. The desktop close warning could not be updated.</p>
          <button type="button" disabled={busy} onClick={() => run(resetCloseWarning)}>Retry cleanup</button>
        </div>
      ) : shell ? (
        <>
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
      {expanded && project?.preview.status === "ready" && (
        <ScriptExpansion bundle={project.preview.bundle} onCollapse={collapse} status={message} error={error} />
      )}
      {destination && <ScriptResolution destination={destination} applied={dirty} error={error}
        newProject={Boolean(project?.snapshot.recoveryKey.startsWith("new:"))}
        onDismiss={() => { if (!busy) setDestination(null); }} onEdit={showDraft}
        onContinue={action => finish(destination, action)} />}
    </section>
    </ScriptContext.Provider>
    </LanguageHost.Provider>
  );
}
