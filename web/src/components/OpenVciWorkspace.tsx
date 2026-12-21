import { useEffect, useRef, useState } from "react";
import { rememberDesktopArchive } from "../scripts/archiveTrust";
import type { BundleEntry } from "../bundle";
import { errorMessage } from "../errorMessage";
import { useAppStore } from "../store";
import { strings } from "../strings";
import type { DoctorCheck, HostTransport } from "../transport";
import { getRdf2XmlCheck } from "../transport/hostApi";
import {
  buildVciSession,
  clearCompiledGraphicsFolder,
  exportVciSession,
  pickCompiledGraphicsFolder,
  pickVciWorkspace,
  planVciSession,
  type VciRequiredGap,
  type VciSelection,
  type VciSessionPlan,
  type VciWorkspace,
} from "../transport/vciSession";
import type { TiaRead } from "../transport/tiaLive";
import { ReadFromTia } from "./ReadFromTia";
import type { SystemCheckFeature } from "./SystemCheck";
import { VciRegistryControls } from "./VciRegistryControls";
import "./openVciWorkspace.css";

const EMPTY_SELECTION: VciSelection = { selected: [], excluded: [] };
const rdf2xmlText = strings.systemCheck.rdf2xml;

type Preview =
  | { workspaceId: string; selection: VciSelection; plan: VciSessionPlan }
  | { workspaceId: string; selection: VciSelection; error: string };

interface OpenVciWorkspaceProps {
  transport: HostTransport;
  onOpen: (entries: Promise<BundleEntry[]>, desktopProduced?: boolean, previewGaps?: VciRequiredGap[]) => Promise<void>;
  onWorkspaceChange: () => void;
  hasLiveCheckIssue?: boolean;
  cachedRdf2xml?: DoctorCheck | undefined;
  onShowSystemCheck?: (feature: SystemCheckFeature, opener: HTMLButtonElement) => void;
}

export function OpenVciWorkspace({
  transport,
  onOpen,
  onWorkspaceChange,
  hasLiveCheckIssue = false,
  cachedRdf2xml,
  onShowSystemCheck,
}: OpenVciWorkspaceProps) {
  const [workspace, setWorkspace] = useState<VciWorkspace | null>(null);
  const [selection, setSelection] = useState(EMPTY_SELECTION);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<
    "picking" | "picking-compiled" | "building" | "exporting" | null
  >(null);
  const [liveBusy, setLiveBusy] = useState(false);
  const workspaceBusy = busy !== null || liveBusy;
  const [problem, setProblem] = useState<string | null>(null);
  const [previewOffer, setPreviewOffer] = useState<{ previewConsentToken: string; requiredGaps: VciRequiredGap[] } | null>(null);
  const [savedArchive, setSavedArchive] =
    useState<Awaited<ReturnType<typeof exportVciSession>>>(null);
  const [compiledFolder, setCompiledFolder] = useState<string | null>(null);
  const [confirmUnverifiedCompiled, setConfirmUnverifiedCompiled] = useState(false);
  const activeWorkspace = useRef({ id: "", live: false, revision: 0 });
  const [workspaceToolCheck, setToolCheck] = useState<
    DoctorCheck | "checking" | "unavailable"
  >("checking");
  const toolCheck = cachedRdf2xml ?? workspaceToolCheck;

  useEffect(() => {
    if (!workspace || workspace.nativeCompiledResources || cachedRdf2xml) return;
    let active = true;
    void getRdf2XmlCheck(transport).then(
      (check) => {
        if (active) setToolCheck(check ?? "unavailable");
      },
      () => {
        if (active) setToolCheck("unavailable");
      },
    );
    return () => {
      active = false;
    };
  }, [workspace, transport, cachedRdf2xml]);

  useEffect(() => {
    if (!workspace || selection.selected.length === 0) return;
    const { workspaceId } = workspace;
    let active = true;
    void planVciSession(transport, workspaceId, selection).then(
      (plan) => {
        if (active) setPreview({ workspaceId, selection, plan });
      },
      (error: unknown) => {
        if (active)
          setPreview({ workspaceId, selection, error: errorMessage(error) });
      },
    );
    return () => {
      active = false;
    };
  }, [workspace, selection, transport]);

  const pick = async (): Promise<void> => {
    setBusy("picking");
    setProblem(null);
    setSavedArchive(null);
    try {
      const picked = await pickVciWorkspace(transport);
      if (picked) {
        onWorkspaceChange();
        activeWorkspace.current = {
          id: picked.workspaceId,
          live: Boolean(picked.liveTarget),
          revision: activeWorkspace.current.revision + 1,
        };
        setWorkspace(picked);
        setCompiledFolder(null);
        setConfirmUnverifiedCompiled(false);
        setPreviewOffer(null);
        setToolCheck("checking");
        setSelection(EMPTY_SELECTION);
        setPreview(null);
        setFilter("");
      }
    } catch (error: unknown) {
      setProblem(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const openRead = (read: TiaRead): void => {
    onWorkspaceChange();
    activeWorkspace.current = {
      id: read.workspace.workspaceId,
      live: Boolean(read.workspace.liveTarget),
      revision: activeWorkspace.current.revision + 1,
    };
    setProblem(null);
    setSavedArchive(null);
    setWorkspace(read.workspace);
    setCompiledFolder(read.compiledFolder);
    setConfirmUnverifiedCompiled(false);
    setPreviewOffer(null);
    setToolCheck("checking");
    setSelection({ selected: read.selected, excluded: [] });
    setPreview(null);
    setFilter("");
  };

  const makeWorkspaceOffline = (workspaceId: string): void => {
    if (activeWorkspace.current.id !== workspaceId || !activeWorkspace.current.live) return;
    activeWorkspace.current.live = false;
    activeWorkspace.current.revision++;
    setWorkspace((current) => current && { ...current, liveTarget: null });
    setCompiledFolder(null);
    setConfirmUnverifiedCompiled(false);
    setPreviewOffer(null);
    setPreview(null);
  };

  const pickCompiled = async (): Promise<void> => {
    if (!workspace) return;
    const revision = activeWorkspace.current.revision;
    setBusy("picking-compiled");
    setProblem(null);
    try {
      const folder = await pickCompiledGraphicsFolder(
        transport,
        workspace.workspaceId,
      );
      if (folder && activeWorkspace.current.revision === revision) {
        setCompiledFolder(folder);
        setConfirmUnverifiedCompiled(false);
        setPreviewOffer(null);
      }
    } catch (error: unknown) {
      setProblem(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const clearCompiled = async (): Promise<void> => {
    if (!workspace) return;
    setBusy("picking-compiled");
    setProblem(null);
    try {
      await clearCompiledGraphicsFolder(transport, workspace.workspaceId);
      setCompiledFolder(null);
      setConfirmUnverifiedCompiled(false);
      setPreviewOffer(null);
    } catch (error: unknown) {
      setProblem(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const trackCompiledFolder = () => {
    const revision = activeWorkspace.current.revision;
    return (folder: string | null, warning?: string | null): void => {
      if (activeWorkspace.current.revision !== revision) return;
      setCompiledFolder(folder);
      if (warning) setProblem(warning);
    };
  };

  const saveArchive = async (): Promise<void> => {
    if (!workspace) return;
    setBusy("exporting");
    setProblem(null);
    setSavedArchive(null);
    try {
      const archive = await exportVciSession(
        transport,
        workspace.workspaceId,
        selection,
        compiledFolder !== null,
        trackCompiledFolder(),
        confirmUnverifiedCompiled,
      );
      setSavedArchive(archive);
      if (transport.mode === "desktop" && archive?.archiveSha256) rememberDesktopArchive(archive.archiveSha256);
    } catch (error: unknown) {
      setProblem(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const build = async (previewConsentToken?: string): Promise<void> => {
    if (!workspace) return;
    const revision = activeWorkspace.current.revision;
    const previousBundle = useAppStore.getState().bundle;
    setBusy("building");
    setProblem(null);
    setPreviewOffer(null);
    try {
      const session = await buildVciSession(
        transport,
        workspace.workspaceId,
        selection,
        compiledFolder !== null,
        trackCompiledFolder(),
        { ...(previewConsentToken ? { previewConsentToken } : {}), confirmUnverifiedCompiled },
      );
      if (revision !== activeWorkspace.current.revision) return;
      if (session.status === "consent-required") {
        setPreviewOffer(session);
        return;
      }
      const current = useAppStore.getState();
      if (current.bundle !== previousBundle || current.exampleLoading) return;
      await onOpen(
        Promise.resolve(session.entries),
        Boolean(workspace.liveTarget),
        session.requiredGaps,
      );
    } catch (error: unknown) {
      setProblem(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const toggle = (path: string, checked: boolean): void => {
    setPreviewOffer(null);
    setSelection(({ selected, excluded }) =>
      checked
        ? {
            selected: [...selected, path],
            excluded: excluded.filter((value) => value !== path),
          }
        : {
            selected: selected.filter((value) => value !== path),
            excluded: [...excluded, path],
          },
    );
  };

  const lastPlan =
    preview?.workspaceId === workspace?.workspaceId &&
    preview &&
    "plan" in preview &&
    selection.selected.length > 0
      ? preview.plan
      : null;
  const currentPreview = preview?.selection === selection ? preview : null;
  const selectedScreens = new Map(lastPlan?.screens.map((s) => [s.path, s]));
  const explicitPaths = new Set(selection.selected);
  const excludedPaths = new Set(selection.excluded);
  const namesByPath = new Map(workspace?.screens.map((s) => [s.path, s.name]));
  const search = filter.trim().toLowerCase();
  const matches = workspace?.screens.filter(
    (screen) =>
      screen.path.toLowerCase().includes(search) ||
      screen.name.toLowerCase().includes(search),
  );
  const error =
    problem ??
    (currentPreview && "error" in currentPreview ? currentPreview.error : null);

  return (
    <section aria-labelledby="vci-heading">
      <h2 id="vci-heading">VCI workspace</h2>
      <button
        type="button"
        disabled={workspaceBusy}
        onClick={() => void pick()}
      >
        {busy === "picking" ? "Opening workspace…" : "Open VCI workspace"}
      </button>
      <ReadFromTia
        transport={transport}
        disabled={busy !== null}
        liveTarget={workspace?.liveTarget ?? null}
        onBusyChange={setLiveBusy}
        onWorkspaceOffline={makeWorkspaceOffline}
        onRead={openRead}
      />
      {hasLiveCheckIssue && onShowSystemCheck && (
        <button type="button" className="system-check-link"
          onClick={(event) => onShowSystemCheck("live", event.currentTarget)}
        >
          {strings.systemCheck.checkLiveRequirements}
        </button>
      )}
      <VciRegistryControls transport={transport} />
      {error && (
        <p role="alert" className="alert">
          {error}
        </p>
      )}
      {workspace && (
        <div className="vci-selection">
          <div className="vci-compiled">
            <label htmlFor="vci-compiled-folder">
              {workspace.liveTarget
                ? "Saved folder for live compiled resources"
                : workspace.nativeCompiledResources ? strings.vci.savedCompileFolder : "Compiled project folder"}
            </label>
            {workspace.liveTarget && (
              <p className="muted">
                Choose the Saved folder for {workspace.liveTarget.deviceName} (
                {workspace.liveTarget.softwareName}) in{" "}
                {workspace.liveTarget.projectPath}.
              </p>
            )}
            <div className="vci-build">
              <input
                id="vci-compiled-folder"
                value={compiledFolder ?? ""}
                readOnly
                aria-describedby={workspace.nativeCompiledResources ? undefined : "vci-rdf2xml-check"}
              />
              <button
                type="button"
                disabled={workspaceBusy}
                onClick={() => void pickCompiled()}
              >
                Choose folder
              </button>
              {compiledFolder && (
                <button
                  type="button"
                  disabled={workspaceBusy}
                  onClick={() => void clearCompiled()}
                >
                  Clear compiled folder
                </button>
              )}
            </div>
            {workspace.nativeCompiledResources && !workspace.liveTarget && compiledFolder && (
              <label>
                <input
                  type="checkbox"
                  checked={confirmUnverifiedCompiled}
                  disabled={workspaceBusy}
                  onChange={(event) => {
                    setConfirmUnverifiedCompiled(event.target.checked);
                    setPreviewOffer(null);
                  }}
                />{" "}{strings.vci.confirmUnverifiedCompiled}
              </label>
            )}
            {!workspace.nativeCompiledResources && (
              <small id="vci-rdf2xml-check" role="status" className="muted">
                {toolCheck === "checking"
                  ? rdf2xmlText.checking
                  : toolCheck === "unavailable"
                    ? rdf2xmlText.unavailable
                    : rdf2xmlText.result(toolCheck.status === "pass", toolCheck.detail)}
              </small>
            )}
            {!workspace.nativeCompiledResources && onShowSystemCheck && toolCheck !== "checking" &&
              (toolCheck === "unavailable" || toolCheck.status !== "pass") && (
                <button type="button" className="system-check-link"
                  onClick={(event) => onShowSystemCheck("compiled", event.currentTarget)}
                >
                  {strings.systemCheck.checkCompiledRequirements}
                </button>
              )}
            {compiledFolder &&
              (busy === "building" || busy === "exporting") && (
                <p role="status">{strings.vci.readingCompiledResources}</p>
              )}
          </div>
          {workspace.diagnostics.length > 0 && (
            <details>
              <summary>
                {workspace.diagnostics.length} workspace diagnostics
              </summary>
              <ul>
                {workspace.diagnostics.map((diagnostic, index) => (
                  <li key={index}>
                    {diagnostic.path} · {diagnostic.message}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {workspace.screens.length === 0 ? (
            <p>No screens were found in the workspace.</p>
          ) : (
            <fieldset>
              <legend>Choose screens</legend>
              <label className="vci-filter">
                Filter screens
                <input
                  type="search"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                />
              </label>
              <div className="vci-options">
                {matches?.length === 0 && <p>No matching screens.</p>}
                {matches?.map((screen) => {
                  const planned = selectedScreens.get(screen.path);
                  const explicit = explicitPaths.has(screen.path);
                  const automatic =
                    planned !== undefined &&
                    !planned.explicit &&
                    !excludedPaths.has(screen.path);
                  return (
                    <div className="vci-option" key={screen.path}>
                      <label>
                        <input
                          type="checkbox"
                          checked={explicit || automatic}
                          disabled={workspaceBusy}
                          onChange={(event) =>
                            toggle(screen.path, event.target.checked)
                          }
                        />
                        <span>
                          <strong>{screen.name}</strong>
                          <small>{screen.path}</small>
                        </span>
                      </label>
                      {!explicit &&
                        automatic &&
                        planned.reasons.map((reason) => (
                          <small
                            className="vci-reason"
                            key={JSON.stringify(reason)}
                          >
                            Added from{" "}
                            {namesByPath.get(reason.sourcePath) ??
                              reason.sourcePath}{" "}
                            ({reason.reason})
                          </small>
                        ))}
                      {(explicit || automatic) &&
                        screen.diagnostics.length > 0 && (
                          <details className="vci-reason">
                            <summary>
                              {screen.diagnostics.length} reference diagnostics
                            </summary>
                            <ul>
                              {screen.diagnostics.map((diagnostic, index) => (
                                <li key={index}>{diagnostic}</li>
                              ))}
                            </ul>
                          </details>
                        )}
                    </div>
                  );
                })}
              </div>
              <div className="vci-build">
                <button
                  type="button"
                  disabled={
                    workspaceBusy ||
                    !currentPreview ||
                    !("plan" in currentPreview)
                  }
                  onClick={() => void build()}
                >
                  {busy === "building"
                    ? "Building session…"
                    : "Open session bundle"}
                </button>
                <span role="status" className="muted">
                  {currentPreview && "plan" in currentPreview
                    ? `${currentPreview.plan.screens.length} screens selected`
                    : selection.selected.length > 0 && !currentPreview
                      ? "Checking referenced screens…"
                      : ""}
                </span>
              </div>
              {previewOffer && (
                <section aria-labelledby="vci-preview-offer">
                  <p id="vci-preview-offer" role="alert" className="alert">{strings.vci.previewOffer}</p>
                  <ul>
                    {previewOffer.requiredGaps.map((gap, index) => (
                      <li key={index}>{gap.path} · {gap.message}</li>
                    ))}
                  </ul>
                  <div className="vci-build">
                    <button type="button" disabled={workspaceBusy} onClick={() => void build(previewOffer.previewConsentToken)}>
                      {strings.vci.openPartialPreview}
                    </button>
                    <button type="button" disabled={workspaceBusy} onClick={() => setPreviewOffer(null)}>
                      {strings.vci.dismissPartialPreview}
                    </button>
                  </div>
                </section>
              )}
              <div>
                <p id="vci-export-contents" className="muted">
                  The ZIP includes the available resources for each selected HMI
                  device, selected screen sources, and resolved faceplate
                  definitions with their graphics.
                </p>
                <button
                  type="button"
                  aria-describedby="vci-export-contents"
                  disabled={
                    workspaceBusy ||
                    !currentPreview ||
                    !("plan" in currentPreview)
                  }
                  onClick={() => void saveArchive()}
                >
                  {busy === "exporting"
                    ? "Saving archive…"
                    : "Save as .deifinu ZIP"}
                </button>
                {savedArchive && (
                  <p role="status">
                    Saved {savedArchive.fileName}.
                    {savedArchive.graphics &&
                      ` Graphics: ${savedArchive.graphics.written} written, ${savedArchive.graphics.unnamed} unnamed, ${savedArchive.graphics.truncated ? "at least " : ""}${savedArchive.graphics.skipped} skipped.`}
                  </p>
                )}
              </div>
            </fieldset>
          )}
        </div>
      )}
    </section>
  );
}
