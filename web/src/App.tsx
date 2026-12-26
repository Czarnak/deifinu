import { useCallback, useEffect, useRef, useState } from "react";
import { entriesFromArchive } from "./bundle/fromArchive";
import { prepareDesktopArchive } from "./scripts/archiveTrust";
import { BundleView } from "./components/BundleView";
import { EditIcon, MoonIcon, ScreensIcon, SunIcon } from "./components/Icons";
import { OpenBundle } from "./components/OpenBundle";
import { OpenVciWorkspace } from "./components/OpenVciWorkspace";
import { ProjectWorkspace } from "./components/ProjectWorkspace";
import { hasLivePrerequisiteIssue, SystemCheck, type SystemCheckFeature } from "./components/SystemCheck";
import { ViewerLegalDocuments } from "./components/ViewerLegalDocuments";
import { parseExampleFragment, type ExampleRoute } from "./examples/loadExample";
import { useAppStore } from "./store";
import { strings } from "./strings";
import { useTheme } from "./theme";
import type { HostTransport } from "./transport";

const text = strings.app;
const commit = import.meta.env.DEIFINU_COMMIT;
const preflightKey = "deifinu:preflight-completed";

interface SystemCheckRequest {
  firstRun: boolean;
  feature?: SystemCheckFeature;
  opener?: HTMLElement;
}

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
  const [editing, setEditing] = useState(false);
  const [liveBusy, setLiveBusy] = useState(false);
  const [systemCheck, setSystemCheck] = useState<SystemCheckRequest | null>(() =>
    isDesktop && showFirstRun() ? { firstRun: true } : null);
  const dialog = useRef<HTMLDialogElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);

  const followExampleFragment = useCallback(() => {
    const route = parseExampleFragment(window.location.hash);
    if (route) void openExample(route);
    else cancelExample();
  }, [openExample, cancelExample]);

  useEffect(() => {
    followExampleFragment();
    window.addEventListener("hashchange", followExampleFragment);
    return () => {
      window.removeEventListener("hashchange", followExampleFragment);
      cancelExample();
    };
  }, [followExampleFragment, cancelExample]);

  function navigateExample({ example, screen }: ExampleRoute): void {
    const params = new URLSearchParams({ example });
    if (screen !== undefined) params.set("screen", screen);
    const fragment = "#" + params.toString();
    if (window.location.hash !== fragment) window.history.pushState(null, "", fragment);
    followExampleFragment();
  }

  function clearExampleFragment(): void {
    if (window.location.hash === "") return;
    const url = new URL(window.location.href);
    url.hash = "";
    window.history.replaceState(window.history.state, "", url);
  }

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

  const mainClass = editing ? "project-main" : bundle.status === "ready" ? "viewer-main" : "welcome-main";

  return (
    <>
      <a className="skip-link" href="#main-content">Skip to main content</a>
      <header className="app-header">
        <div className="app-header__brand">
          <span className="app-header__logo" aria-hidden="true">
            <ScreensIcon size={16} />
          </span>
          <h1>{text.title}</h1>
          <span className="badge">
            <span className="visually-hidden">{text.modeLabel}: </span>
            {text.mode[transport.mode]}
          </span>
        </div>
        <div className="app-header__actions">
          {!editing && (
            <button type="button" className="btn-secondary" disabled={liveBusy}
              title={liveBusy ? "Wait for the TIA Portal operation to finish." : undefined}
              onClick={() => setEditing(true)}>
              <EditIcon size={15} />
              Screen editor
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
              >{strings.systemCheck.heading}</button>
            </nav>
          )}
        </div>
      </header>
      <main id="main-content" tabIndex={-1} className={mainClass}>
        {editing ? (
          <ProjectWorkspace transport={transport} onBack={() => setEditing(false)} />
        ) : (
          <>
            <OpenBundle
              welcome={bundle.status === "idle" && !exampleLoading}
              onExample={() => navigateExample({ example: "demo" })}
              onOpen={(entries) => {
                clearExampleFragment();
                void openBundle(entries);
              }}
              onArchive={isDesktop ? (file) => {
                clearExampleFragment();
                const prepared = prepareDesktopArchive(file);
                void openBundle(prepared.then(({ archive }) => entriesFromArchive(archive)),
                  prepared.then(({ desktopProduced }) => desktopProduced));
              } : undefined}
            />
            {isDesktop && (
              <OpenVciWorkspace
                transport={transport}
                onLiveBusyChange={setLiveBusy}
                onOpen={(entries, desktopProduced, previewGaps) => {
                  clearExampleFragment();
                  return openVciBundle(entries, desktopProduced, previewGaps);
                }}
                onWorkspaceChange={discardVciBundle}
                hasLiveCheckIssue={hasLivePrerequisiteIssue(lastDoctorChecks)}
                onShowSystemCheck={(feature, opener) => setSystemCheck({ firstRun: false, feature, opener })}
              />
            )}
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
              onExampleScreenChange={navigateExample}
            />
          </>
        )}
      </main>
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
      <footer className="build-footer">
        <span>{text.version} {import.meta.env.DEIFINU_VERSION}</span>
        <span>{text.commit} <code title={commit ?? undefined}>{commit?.slice(0, 12) ?? text.unknownCommit}</code></span>
        {isDesktop && <ViewerLegalDocuments transport={transport} />}
      </footer>
    </>
  );
}
