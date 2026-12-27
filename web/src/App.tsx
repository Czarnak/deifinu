import { useCallback, useEffect, useRef, useState } from "react";
import { entriesFromFileList } from "./bundle";
import { entriesFromArchive } from "./bundle/fromArchive";
import { BundleSummary } from "./components/BundleSummary";
import { BundleReport, BundleView } from "./components/BundleView";
import {
  CodeIcon, DownloadIcon, InfoIcon, MenuIcon, MoonIcon, RegistryIcon, SaveIcon,
  ScreensIcon, ShieldCheckIcon, SunIcon, TagIcon, TiaSyncIcon, UndoIcon,
} from "./components/Icons";
import { MainMenuDrawer } from "./components/MainMenuDrawer";
import { OpenVciWorkspace } from "./components/OpenVciWorkspace";
import {
  ProjectWorkspace,
  type WorkspacePanel,
  type WorkspaceShellCommands,
  type WorkspaceShellExternalOpen,
  type WorkspaceShellState,
} from "./components/ProjectWorkspace";
import { StartupMenu } from "./components/StartupMenu";
import { hasLivePrerequisiteIssue, SystemCheck, type SystemCheckFeature } from "./components/SystemCheck";
import { VciRegistryControls } from "./components/VciRegistryControls";
import "./components/appShell.css";
import { canEditOpenedBundle, projectFromOpenedBundle } from "./editor/projectFromBundle";
import { parseExampleFragment, type ExampleRoute } from "./examples/loadExample";
import { prepareDesktopArchive } from "./scripts/archiveTrust";
import { useAppStore } from "./store";
import { strings } from "./strings";
import { useTheme } from "./theme";
import type { HostTransport } from "./transport";

const text = strings.app;
const preflightKey = "deifinu:preflight-completed";
const FOLDER_INPUT = { webkitdirectory: "" };

type RailTab = "canvas" | "scripts" | "tags" | "tia" | "problems" | "registry";
type CanvasMode = "edit" | "simulate";

interface SystemCheckRequest {
  firstRun: boolean;
  feature?: SystemCheckFeature;
  opener?: HTMLElement;
}

const INITIAL_WORKSPACE_STATE: WorkspaceShellState = {
  hasProject: false,
  projectName: null,
  dirty: false,
  unsaved: false,
  busy: false,
  blocked: false,
  draftCount: 0,
  hasSessions: false,
  undoCount: 0,
  canSave: false,
  zipRequired: false,
  zipBlocked: false,
  liveLink: "off",
  canLiveLink: false,
  promotedFromBundle: false,
  editorWide: true,
  hasRecovery: false,
  hasResourceBack: false,
};

function showFirstRun(): boolean {
  if (typeof window === "undefined") return false;
  try { return window.localStorage.getItem(preflightKey) !== "1"; }
  catch { return true; }
}

function completeFirstRun(): void {
  try { window.localStorage.setItem(preflightKey, "1"); }
  catch { /* Continue works even when this profile cannot save the preference. */ }
}

/** A folder dropped beside the drop zone would otherwise make the browser leave the app to open it. */
function useIgnoreStrayDrops(): void {
  useEffect(() => {
    const ignore = (event: Event): void => event.preventDefault();
    window.addEventListener("dragover", ignore);
    window.addEventListener("drop", ignore);
    return () => {
      window.removeEventListener("dragover", ignore);
      window.removeEventListener("drop", ignore);
    };
  }, []);
}

export function App({ transport }: { transport: HostTransport }) {
  const bundle = useAppStore((state) => state.bundle);
  const exampleLoading = useAppStore((state) => state.exampleLoading);
  const doctor = useAppStore((state) => state.doctor);
  const lastDoctorChecks = useAppStore((state) => state.lastDoctorChecks);
  const openBundle = useAppStore((state) => state.openBundle);
  const openExample = useAppStore((state) => state.openExample);
  const cancelExample = useAppStore((state) => state.cancelExample);
  const openVciBundle = useAppStore((state) => state.openVciBundle);
  const discardVciBundle = useAppStore((state) => state.discardVciBundle);
  const runSystemCheck = useAppStore((state) => state.runSystemCheck);
  const isDesktop = transport.mode === "desktop";
  const { theme, toggleTheme } = useTheme(transport);

  const [rail, setRail] = useState<RailTab>("canvas");
  const [canvasMode, setCanvasMode] = useState<CanvasMode>("simulate");
  const [menuOpen, setMenuOpen] = useState(false);
  const [liveBusy, setLiveBusy] = useState(false);
  const [workspaceState, setWorkspaceState] = useState<WorkspaceShellState>(INITIAL_WORKSPACE_STATE);
  const [externalOpen, setExternalOpen] = useState<WorkspaceShellExternalOpen | null>(null);
  const externalOpenId = useRef(0);
  const workspaceCommands = useRef<WorkspaceShellCommands | null>(null);

  const [systemCheck, setSystemCheck] = useState<SystemCheckRequest | null>(() =>
    isDesktop && showFirstRun() ? { firstRun: true } : null);
  const dialog = useRef<HTMLDialogElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const bundleFolderInput = useRef<HTMLInputElement>(null);
  const bundleArchiveInput = useRef<HTMLInputElement>(null);

  const triggerProjectOpen = useCallback((
    action: WorkspaceShellExternalOpen["action"],
    options?: { promotedFromBundle?: boolean; initialPanel?: WorkspacePanel },
  ) => {
    const id = ++externalOpenId.current;
    const initialPanel = options?.initialPanel ?? "edit";
    setRail("canvas");
    setCanvasMode(initialPanel === "run" ? "simulate" : "edit");
    setExternalOpen({
      id,
      action,
      initialPanel,
      ...(options?.promotedFromBundle && { promotedFromBundle: true }),
    });
  }, []);

  const followExampleFragment = useCallback(() => {
    const route = parseExampleFragment(window.location.hash);
    if (route) void openExample(route);
    else cancelExample();
  }, [openExample, cancelExample]);

  useEffect(() => {
    followExampleFragment();
    const onHashChange = () => {
      if (parseExampleFragment(window.location.hash)) {
        setRail("canvas");
        setCanvasMode("simulate");
      }
      followExampleFragment();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
      cancelExample();
    };
  }, [followExampleFragment, cancelExample]);

  function navigateExample({ example, screen }: ExampleRoute): void {
    const params = new URLSearchParams({ example });
    if (screen !== undefined) params.set("screen", screen);
    const fragment = "#" + params.toString();
    if (window.location.hash !== fragment) window.history.pushState(null, "", fragment);
    setRail("canvas");
    setCanvasMode("simulate");
    followExampleFragment();
  }

  function clearExampleFragment(): void {
    if (window.location.hash === "") return;
    const url = new URL(window.location.href);
    url.hash = "";
    window.history.replaceState(window.history.state, "", url);
  }

  function openArchiveFile(file: File): void {
    clearExampleFragment();
    setRail("canvas");
    setCanvasMode("simulate");
    if (isDesktop) {
      const prepared = prepareDesktopArchive(file);
      void openBundle(
        prepared.then(({ archive }) => entriesFromArchive(archive)),
        prepared.then(({ desktopProduced }) => desktopProduced),
      );
    } else {
      void openBundle(entriesFromArchive(file));
    }
  }

  function handlePromoteBundle(): void {
    if (bundle.status !== "ready" || !canEditOpenedBundle(bundle.bundle)) return;
    const targetBundle = bundle.bundle;
    clearExampleFragment();
    triggerProjectOpen(async () => {
      const snapshot = await projectFromOpenedBundle(targetBundle);
      discardVciBundle();
      return snapshot;
    }, { promotedFromBundle: true, initialPanel: "edit" });
  }

  function handleWorkspacePanelChange(panel: WorkspacePanel): void {
    if (panel === "edit") {
      setRail("canvas");
      setCanvasMode("edit");
    } else if (panel === "run") {
      setRail("canvas");
      setCanvasMode("simulate");
    } else if (panel === "export") {
      setRail("tia");
    } else {
      setRail(panel);
    }
  }

  const workspacePanel: WorkspacePanel =
    rail === "scripts" ? "scripts"
      : rail === "tags" ? "tags"
        : rail === "problems" ? "problems"
          : rail === "tia" ? "export"
            : canvasMode === "edit" ? "edit" : "run";

  useEffect(() => {
    const panel = dialog.current;
    if (!isDesktop || !panel || !systemCheck) return;
    if (!panel.open) panel.showModal();
    if (systemCheck.feature) {
      const details = panel.querySelector<HTMLDetailsElement>(`[data-system-check-feature="${systemCheck.feature}"]`);
      if (details) {
        details.open = true;
        details.querySelector("summary")?.focus();
        return;
      }
    }
    panel.querySelector<HTMLButtonElement>("#system-check-continue")?.focus();
  }, [isDesktop, systemCheck]);

  function closeSystemCheck(continued: boolean): void {
    if (continued) completeFirstRun();
    dialog.current?.close();
    setSystemCheck(null);
    const opener = systemCheck?.opener;
    if (opener?.isConnected) opener.focus();
    else menuButton.current?.focus();
  }

  useEffect(() => {
    if (!isDesktop) return;
    // The native window waits for a successful viewer mount after WebView2 navigation.
    document.documentElement.dataset.viewerReady = "true";
    return () => { delete document.documentElement.dataset.viewerReady; };
  }, [isDesktop]);

  useEffect(() => {
    if (isDesktop) void runSystemCheck(transport);
  }, [isDesktop, transport, runSystemCheck]);
  useIgnoreStrayDrops();

  const hasBundleView = bundle.status !== "idle" || exampleLoading;
  const hasProject = workspaceState.hasProject;
  const hasActiveWorkspace = hasProject || hasBundleView;
  const canEditBundle = bundle.status === "ready" && canEditOpenedBundle(bundle.bundle);
  const activeTitle = hasProject
    ? workspaceState.projectName
    : bundle.status === "ready"
      ? bundle.bundle.manifest.name
      : null;
  const sourceBadge = hasProject
    ? workspaceState.promotedFromBundle ? "Draft copy" : "Editable"
    : bundle.status === "ready" ? "Read-only" : null;
  const showVciHost = isDesktop && (rail === "tia" || (!hasActiveWorkspace && rail === "canvas"));
  const showStartup = !hasActiveWorkspace && rail === "canvas";
  const showProjectPane = hasProject && (rail === "canvas" || rail === "scripts" || rail === "tags" || rail === "problems" || rail === "tia");
  const showBundleCanvas = !hasProject && hasBundleView && rail === "canvas";
  const showBundleInfo = !hasProject && bundle.status === "ready" && rail === "problems";
  const showRegistryPane = isDesktop && rail === "registry";
  const hasLiveIssue = hasLivePrerequisiteIssue(lastDoctorChecks);

  const openProjectAction = () => {
    if (isDesktop) workspaceCommands.current?.openProject();
    else workspaceCommands.current?.openBrowserZip();
  };
  const newProjectAction = () => {
    if (isDesktop) workspaceCommands.current?.createProject();
    else {
      setRail("canvas");
      setMenuOpen(false);
    }
  };
  const returnHome = () => {
    if (hasProject) {
      workspaceCommands.current?.close();
    } else {
      clearExampleFragment();
      discardVciBundle();
      setRail("canvas");
      setCanvasMode("simulate");
    }
  };

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">Skip to main content</a>

      <header className="app-topbar">
        <div className="app-topbar__left">
          <button
            type="button"
            className="btn-secondary app-topbar__menu-btn"
            aria-haspopup="dialog"
            aria-expanded={menuOpen}
            aria-label="Open menu"
            onClick={() => setMenuOpen(true)}
          >
            <MenuIcon size={15} />
            <span>Menu</span>
          </button>
          <div className="app-topbar__brand">
            <h1>{text.title}</h1>
            <span className="badge">
              <span className="visually-hidden">{text.modeLabel}: </span>
              {text.mode[transport.mode]}
            </span>
          </div>
          {activeTitle && (
            <>
              <span className="app-topbar__sep" aria-hidden="true">/</span>
              <span className="app-topbar__title" title={activeTitle}>{activeTitle}</span>
              {sourceBadge && (
                <span className="badge">{sourceBadge}</span>
              )}
              {hasProject && workspaceState.dirty && (
                <span className="project-unsaved" role="status">Unsaved changes</span>
              )}
            </>
          )}
        </div>

        {hasActiveWorkspace && rail === "canvas" && (
          <div className="app-topbar__center">
            <div className="mode-switch" role="group" aria-label="Workspace mode">
              <button
                type="button"
                aria-pressed={hasProject ? canvasMode === "edit" : false}
                disabled={hasProject
                  ? workspaceState.blocked || workspaceState.hasRecovery || !workspaceState.editorWide
                  : !canEditBundle || liveBusy}
                title={!hasProject && !canEditBundle
                  ? "This bundle has no retained SIMATIC SD sources to edit."
                  : liveBusy ? "Wait for the TIA Portal operation to finish." : undefined}
                onClick={() => {
                  if (hasProject) {
                    setCanvasMode("edit");
                    setRail("canvas");
                  } else {
                    handlePromoteBundle();
                  }
                }}
              >
                Edit
              </button>
              <button
                type="button"
                aria-pressed={hasProject ? canvasMode === "simulate" : true}
                disabled={hasProject && (workspaceState.blocked || workspaceState.hasRecovery)}
                onClick={() => {
                  setCanvasMode("simulate");
                  setRail("canvas");
                }}
              >
                Simulate
              </button>
            </div>
          </div>
        )}

        <div className="app-topbar__actions">
          {hasProject && workspaceState.hasResourceBack && (
            <button
              type="button"
              className="btn-secondary"
              disabled={workspaceState.busy}
              onClick={() => workspaceCommands.current?.backToScript()}
            >
              Back to script
            </button>
          )}
          {hasProject && workspaceState.hasSessions && (
            <button
              type="button"
              className="btn-secondary"
              disabled={workspaceState.busy}
              title="Review scripts held in memory"
              onClick={() => workspaceCommands.current?.openDrafts()}
            >
              Script drafts ({workspaceState.draftCount})
            </button>
          )}
          {hasProject && (workspaceState.editorWide || rail === "scripts" || rail === "tags") && (
            <button
              type="button"
              className="btn-secondary"
              disabled={workspaceState.blocked || workspaceState.undoCount === 0}
              title="Undo (Ctrl+Z)"
              onClick={() => workspaceCommands.current?.undo()}
            >
              <UndoIcon size={14} />
              Undo
            </button>
          )}
          {hasProject && workspaceState.canSave && (
            <button
              type="button"
              disabled={workspaceState.blocked || workspaceState.zipRequired || workspaceState.hasRecovery}
              onClick={() => workspaceCommands.current?.save()}
            >
              <SaveIcon size={14} />
              Save
            </button>
          )}
          {hasProject && !isDesktop && (
            <button
              type="button"
              className="btn-secondary"
              disabled={workspaceState.zipBlocked}
              onClick={() => workspaceCommands.current?.downloadZip()}
            >
              <DownloadIcon size={14} />
              Download ZIP
            </button>
          )}
          {hasProject && workspaceState.canLiveLink && (
            <button
              type="button"
              className="btn-secondary"
              disabled={workspaceState.blocked || workspaceState.hasRecovery}
              onClick={() => workspaceCommands.current?.setLiveLink(
                workspaceState.liveLink === "on" ? "paused" : "on",
              )}
            >
              {workspaceState.liveLink === "on" ? "Pause link" : workspaceState.liveLink === "paused" ? "Resume link" : "Live link"}
            </button>
          )}
          <button
            type="button"
            className="theme-toggle"
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            onClick={toggleTheme}
          >
            {theme === "dark" ? <SunIcon size={15} /> : <MoonIcon size={15} />}
            <span>{theme === "dark" ? "Light" : "Dark"}</span>
          </button>
          {isDesktop && (
            <nav className="desktop-menu" aria-label={strings.systemCheck.menu}>
              <button
                ref={menuButton}
                type="button"
                className="btn-secondary"
                aria-haspopup="dialog"
                onClick={(event) => setSystemCheck({ firstRun: false, opener: event.currentTarget })}
              >
                {strings.systemCheck.heading}
              </button>
            </nav>
          )}
        </div>
      </header>

      <div className="app-body">
        <nav className="activity-rail" aria-label="Workspace navigation">
          <button
            type="button"
            className="activity-rail__btn"
            aria-label="Canvas"
            title="Canvas (Edit & Simulate)"
            aria-pressed={rail === "canvas"}
            onClick={() => setRail("canvas")}
          >
            <ScreensIcon size={18} />
          </button>
          <button
            type="button"
            className="activity-rail__btn"
            aria-label="Global scripts"
            title={hasProject ? "Global scripts" : "Open or convert a project to edit global scripts"}
            aria-pressed={rail === "scripts"}
            disabled={!hasProject || workspaceState.blocked || workspaceState.hasRecovery}
            onClick={() => setRail("scripts")}
          >
            <CodeIcon size={18} />
          </button>
          <button
            type="button"
            className="activity-rail__btn"
            aria-label="Internal tags"
            title={hasProject ? "Internal tags" : "Open or convert a project to edit internal tags"}
            aria-pressed={rail === "tags"}
            disabled={!hasProject || workspaceState.blocked || workspaceState.hasRecovery}
            onClick={() => setRail("tags")}
          >
            <TagIcon size={18} />
          </button>
          {isDesktop && (
            <button
              type="button"
              className="activity-rail__btn"
              aria-label="TIA Portal & VCI"
              title="TIA Portal & VCI (Read, compile, export)"
              aria-pressed={rail === "tia"}
              onClick={() => setRail("tia")}
            >
              <TiaSyncIcon size={18} />
              {hasLiveIssue && <span className="activity-rail__dot" aria-hidden="true" />}
            </button>
          )}
          <button
            type="button"
            className="activity-rail__btn"
            aria-label="Problems & Info"
            title="Problems, bundle summary & coverage"
            aria-pressed={rail === "problems"}
            disabled={!hasActiveWorkspace || (hasProject && workspaceState.hasRecovery)}
            onClick={() => setRail("problems")}
          >
            <InfoIcon size={18} />
          </button>

          <div className="activity-rail__spacer" />

          {isDesktop && (
            <button
              type="button"
              className="activity-rail__btn"
              aria-label="Faceplate registry"
              title="Faceplate registry"
              aria-pressed={rail === "registry"}
              onClick={() => setRail("registry")}
            >
              <RegistryIcon size={18} />
            </button>
          )}
          {isDesktop && (
            <button
              type="button"
              className="activity-rail__btn"
              aria-label="Open system check"
              title={strings.systemCheck.heading}
              onClick={(event) => setSystemCheck({ firstRun: false, opener: event.currentTarget })}
            >
              <ShieldCheckIcon size={18} />
            </button>
          )}
          <button
            type="button"
            className="activity-rail__btn"
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            onClick={toggleTheme}
          >
            {theme === "dark" ? <SunIcon size={18} /> : <MoonIcon size={18} />}
          </button>
        </nav>

        <main id="main-content" tabIndex={-1} className="app-stage">
          {hasProject && workspaceState.promotedFromBundle && (
            <div className="readonly-draft-banner" role="status">
              <span>
                <strong>Draft copy</strong> — Editing a local copy of <strong>{workspaceState.projectName}</strong>.
                {isDesktop ? " Use New project from bundle to save permanently." : " Download a project ZIP to keep your edits."}
              </span>
              {!isDesktop && (
                <button
                  type="button"
                  disabled={workspaceState.zipBlocked}
                  onClick={() => workspaceCommands.current?.downloadZip()}
                >
                  Download project ZIP
                </button>
              )}
            </div>
          )}

          {showStartup && (
            <StartupMenu
              transport={transport}
              liveBusy={liveBusy}
              hasLiveCheckIssue={hasLiveIssue}
              onOpenBundle={(entries) => {
                clearExampleFragment();
                setRail("canvas");
                setCanvasMode("simulate");
                void openBundle(entries);
              }}
              onOpenArchiveFile={openArchiveFile}
              onTriggerBundleFolder={() => bundleFolderInput.current?.click()}
              onTriggerBundleZip={() => bundleArchiveInput.current?.click()}
              onExample={() => navigateExample({ example: "demo" })}
              onDesktopNewProject={() => workspaceCommands.current?.createProject()}
              onDesktopOpenProject={() => workspaceCommands.current?.openProject()}
              onDesktopNewFromBundle={() => workspaceCommands.current?.createFromBundle()}
              onBrowserNewProject={(name) => workspaceCommands.current?.createBrowserByName(name)}
              onBrowserOpenInPlace={() => workspaceCommands.current?.openBrowserInPlace()}
              onBrowserOpenFolder={() => workspaceCommands.current?.openBrowserFolder()}
              onBrowserOpenZip={() => workspaceCommands.current?.openBrowserZip()}
              onOpenTiaHub={isDesktop ? () => setRail("tia") : undefined}
              onOpenRegistry={isDesktop ? () => setRail("registry") : undefined}
              onOpenSystemCheck={isDesktop
                ? (opener) => setSystemCheck({ firstRun: false, opener })
                : undefined}
            />
          )}

          {isDesktop && (
            <div
              className={rail === "tia" ? "app-pane" : "startup-vci-host"}
              hidden={!showVciHost}
            >
              <div className={rail === "tia" ? "tia-hub" : undefined}>
                <div className={rail === "tia" ? "tia-hub__card" : undefined}>
                  <OpenVciWorkspace
                    transport={transport}
                    showRegistry={false}
                    onLiveBusyChange={setLiveBusy}
                    onOpen={(entries, desktopProduced, previewGaps) => {
                      clearExampleFragment();
                      setRail("canvas");
                      setCanvasMode("simulate");
                      return openVciBundle(entries, desktopProduced, previewGaps);
                    }}
                    onWorkspaceChange={discardVciBundle}
                    hasLiveCheckIssue={hasLiveIssue}
                    onShowSystemCheck={(feature, opener) => setSystemCheck({ firstRun: false, feature, opener })}
                  />
                </div>
              </div>
            </div>
          )}

          <div
            className={rail === "canvas" ? "app-pane app-pane--canvas" : "app-pane"}
            hidden={!showProjectPane}
          >
            <ProjectWorkspace
              transport={transport}
              onBack={returnHome}
              shell={{
                panel: workspacePanel,
                onPanelChange: handleWorkspacePanelChange,
                externalOpen,
                onStateChange: setWorkspaceState,
                commandRef: workspaceCommands,
              }}
            />
          </div>

          {showBundleCanvas && (
            <div className="app-pane app-pane--canvas">
              {bundle.status === "ready" && bundle.previewGaps && (
                <section aria-label={strings.vci.missingResources}>
                  <p role="status" className="alert">{strings.vci.partialPreviewActive}</p>
                  <details>
                    <summary>{strings.vci.missingResources}</summary>
                    <ul>
                      {bundle.previewGaps.map((gap, index) => (
                        <li key={index}>{gap.path} · {gap.message}</li>
                      ))}
                    </ul>
                  </details>
                </section>
              )}
              <BundleView
                state={bundle.status === "idle" && exampleLoading ? { status: "loading" } : bundle}
                desktopProduced={isDesktop && bundle.status === "ready" && bundle.desktopProduced === true}
                persistScriptDecisions={isDesktop}
                showSummary={false}
                showReport={false}
                onExampleScreenChange={navigateExample}
              />
            </div>
          )}

          {showBundleInfo && bundle.status === "ready" && (
            <div className="app-pane">
              <div className="info-pane">
                <BundleSummary bundle={bundle.bundle} />
                {bundle.previewGaps && (
                  <section className="info-pane__card" aria-label={strings.vci.missingResources}>
                    <p role="status" className="alert">{strings.vci.partialPreviewActive}</p>
                    <ul>
                      {bundle.previewGaps.map((gap, index) => (
                        <li key={index}>{gap.path} · {gap.message}</li>
                      ))}
                    </ul>
                  </section>
                )}
                {bundle.bundle.inventory !== null && (
                  <div className="info-pane__card">
                    <BundleReport inventory={bundle.bundle.inventory} />
                  </div>
                )}
              </div>
            </div>
          )}

          {showRegistryPane && (
            <div className="app-pane">
              <div className="tia-hub">
                <div className="tia-hub__card">
                  <h2>Faceplate registry</h2>
                  <VciRegistryControls transport={transport} />
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Shared hidden file inputs for Startup Menu & slide-over Menu Drawer */}
      <input
        ref={bundleFolderInput}
        type="file"
        hidden
        aria-label={strings.open.inputLabel}
        {...FOLDER_INPUT}
        onChange={(event) => {
          const files = event.target.files;
          if (files) {
            clearExampleFragment();
            setRail("canvas");
            setCanvasMode("simulate");
            void openBundle(entriesFromFileList(files));
          }
          event.target.value = "";
        }}
      />
      <input
        ref={bundleArchiveInput}
        type="file"
        hidden
        aria-label={strings.open.archiveInputLabel}
        accept=".deifinu,.zip,application/zip"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) openArchiveFile(file);
          event.currentTarget.value = "";
        }}
      />

      <MainMenuDrawer
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        transport={transport}
        theme={theme}
        onToggleTheme={toggleTheme}
        liveBusy={liveBusy}
        hasProject={hasProject}
        hasBundle={bundle.status === "ready"}
        canEditBundle={canEditBundle}
        canSave={workspaceState.canSave}
        zipBlocked={workspaceState.zipBlocked}
        onNewProject={newProjectAction}
        onOpenProject={openProjectAction}
        onNewProjectFromBundle={isDesktop ? () => workspaceCommands.current?.createFromBundle() : undefined}
        onOpenBundleFolder={() => bundleFolderInput.current?.click()}
        onOpenBundleZip={() => bundleArchiveInput.current?.click()}
        onOpenExample={() => navigateExample({ example: "demo" })}
        onSaveProject={workspaceState.canSave ? () => workspaceCommands.current?.save() : undefined}
        onDownloadZip={!isDesktop ? () => workspaceCommands.current?.downloadZip() : undefined}
        onPromoteBundle={canEditBundle ? handlePromoteBundle : undefined}
        onReturnHome={returnHome}
        onSelectTia={isDesktop ? () => setRail("tia") : undefined}
        onSelectRegistry={isDesktop ? () => setRail("registry") : undefined}
        onOpenSystemCheck={isDesktop
          ? (opener) => setSystemCheck({ firstRun: false, ...(opener && { opener }) })
          : undefined}
      />

      {isDesktop && (
        <dialog
          className="system-check-dialog"
          aria-labelledby="system-check-heading"
          ref={dialog}
          onCancel={(event) => { event.preventDefault(); closeSystemCheck(false); }}
        >
          {systemCheck && (
            <SystemCheck
              state={doctor}
              transport={transport}
              firstRun={systemCheck.firstRun}
              onRerun={() => void runSystemCheck(transport)}
              onContinue={() => closeSystemCheck(true)}
              onExample={() => {
                closeSystemCheck(true);
                navigateExample({ example: "demo" });
              }}
            />
          )}
        </dialog>
      )}
    </div>
  );
}
