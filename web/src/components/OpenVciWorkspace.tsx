import { useEffect, useState } from "react";
import type { BundleEntry } from "../bundle";
import { errorMessage } from "../errorMessage";
import type { HostTransport } from "../transport";
import {
  buildVciSession,
  exportVciSession,
  pickVciWorkspace,
  planVciSession,
  type VciSelection,
  type VciSessionPlan,
  type VciWorkspace,
} from "../transport/vciSession";
import { VciRegistryControls } from "./VciRegistryControls";
import "./openVciWorkspace.css";

const EMPTY_SELECTION: VciSelection = { selected: [], excluded: [] };

type Preview =
  | { workspaceId: string; selection: VciSelection; plan: VciSessionPlan }
  | { workspaceId: string; selection: VciSelection; error: string };

interface OpenVciWorkspaceProps {
  transport: HostTransport;
  onOpen: (entries: Promise<BundleEntry[]>) => Promise<void>;
  onWorkspaceChange: () => void;
}

export function OpenVciWorkspace({
  transport,
  onOpen,
  onWorkspaceChange,
}: OpenVciWorkspaceProps) {
  const [workspace, setWorkspace] = useState<VciWorkspace | null>(null);
  const [selection, setSelection] = useState(EMPTY_SELECTION);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<"picking" | "building" | "exporting" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [savedArchive, setSavedArchive] = useState<string | null>(null);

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
        setWorkspace(picked);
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

  const saveArchive = async (): Promise<void> => {
    if (!workspace) return;
    setBusy("exporting");
    setProblem(null);
    setSavedArchive(null);
    try {
      setSavedArchive(await exportVciSession(transport, workspace.workspaceId, selection));
    } catch (error: unknown) {
      setProblem(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const build = async (): Promise<void> => {
    if (!workspace) return;
    setBusy("building");
    setProblem(null);
    try {
      await onOpen(buildVciSession(transport, workspace.workspaceId, selection));
    } catch (error: unknown) {
      setProblem(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const toggle = (path: string, checked: boolean): void => {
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
  const matches = workspace?.screens.filter((screen) =>
    screen.path.toLowerCase().includes(search) ||
    screen.name.toLowerCase().includes(search),
  );
  const error = problem ?? (currentPreview && "error" in currentPreview ? currentPreview.error : null);

  return (
    <section aria-labelledby="vci-heading">
      <h2 id="vci-heading">VCI workspace</h2>
      <button type="button" disabled={busy !== null} onClick={() => void pick()}>
        {busy === "picking" ? "Opening workspace…" : "Open VCI workspace"}
      </button>
      <VciRegistryControls transport={transport} />
      {error && <p role="alert" className="alert">{error}</p>}
      {workspace && (
        <div className="vci-selection">
          {workspace.diagnostics.length > 0 && (
            <details>
              <summary>{workspace.diagnostics.length} workspace diagnostics</summary>
              <ul>
                {workspace.diagnostics.map((diagnostic, index) => (
                  <li key={index}>{diagnostic.path} · {diagnostic.message}</li>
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
                    planned !== undefined && !planned.explicit && !excludedPaths.has(screen.path);
                  return (
                    <div className="vci-option" key={screen.path}>
                      <label>
                        <input
                          type="checkbox"
                          checked={explicit || automatic}
                          disabled={busy !== null}
                          onChange={(event) => toggle(screen.path, event.target.checked)}
                        />
                        <span>
                          <strong>{screen.name}</strong>
                          <small>{screen.path}</small>
                        </span>
                      </label>
                      {!explicit && automatic && planned.reasons.map((reason) => (
                        <small className="vci-reason" key={JSON.stringify(reason)}>
                          Added from {namesByPath.get(reason.sourcePath) ?? reason.sourcePath} ({reason.reason})
                        </small>
                      ))}
                      {(explicit || automatic) && screen.diagnostics.length > 0 && (
                        <details className="vci-reason">
                          <summary>{screen.diagnostics.length} reference diagnostics</summary>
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
                  disabled={busy !== null || !currentPreview || !("plan" in currentPreview)}
                  onClick={() => void build()}
                >
                  {busy === "building" ? "Building session…" : "Open session bundle"}
                </button>
                <span role="status" className="muted">
                  {currentPreview && "plan" in currentPreview
                    ? `${currentPreview.plan.screens.length} screens selected`
                    : selection.selected.length > 0 && !currentPreview
                      ? "Checking referenced screens…"
                      : ""}
                </span>
              </div>
              <div>
                <p id="vci-export-contents" className="muted">
                  The ZIP includes the available resources for each selected HMI device,
                  selected screen sources, and resolved faceplate definitions with their graphics.
                </p>
                <button
                  type="button"
                  aria-describedby="vci-export-contents"
                  disabled={busy !== null || !currentPreview || !("plan" in currentPreview)}
                  onClick={() => void saveArchive()}
                >
                  {busy === "exporting" ? "Saving archive…" : "Save as .deifinu ZIP"}
                </button>
                {savedArchive && <p role="status">Saved {savedArchive}.</p>}
              </div>
            </fieldset>
          )}
        </div>
      )}
    </section>
  );
}
