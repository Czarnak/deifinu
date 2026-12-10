import { useEffect, useRef, useState } from "react";
import { errorMessage } from "../errorMessage";
import { HostError, type HostProgress, type HostTransport } from "../transport";
import {
  attachToTia,
  cancelTiaRead,
  listTiaPortals,
  listTiaScreens,
  readFromTia,
  type TiaAttachment,
  type TiaPortal,
  type TiaRead,
  type TiaScreen,
} from "../transport/tiaLive";

interface ReadFromTiaProps {
  transport: HostTransport;
  /** True while the surrounding workspace view is busy. */
  disabled: boolean;
  onAttachmentChange?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onRead: (read: TiaRead) => void;
}

type Stage =
  | { kind: "idle" }
  | { kind: "listing" }
  | { kind: "choosing-portal"; portals: TiaPortal[]; processId: number }
  | { kind: "attaching" }
  | {
      kind: "attached";
      attachment: TiaAttachment;
      device: string;
      screens: TiaScreen[] | null;
    }
  | {
      kind: "reading";
      attachment: TiaAttachment;
      device: string;
      screens: TiaScreen[];
    };

function fileName(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

function screenLabel(screen: TiaScreen): string {
  return screen.group ? `${screen.group}/${screen.name}` : screen.name;
}

function stepText(progress: HostProgress | null): string {
  if (!progress) return "Reading from TIA Portal…";
  const step =
    progress.total === null
      ? `${progress.done + 1}`
      : `${progress.done + 1}/${progress.total}`;
  return progress.message ? `${step}: ${progress.message}` : step;
}

/** "Read from TIA": attach to a running TIA Portal, choose a device's screens, export them live. */
export function ReadFromTia({
  transport, disabled, onAttachmentChange, onBusyChange, onRead,
}: ReadFromTiaProps) {
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [progress, setProgress] = useState<HostProgress | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const activeRead = useRef<string | null>(null);
  const lifetime = useRef(0);
  const screenLoad = useRef(0);
  const liveBusy = stage.kind === "listing" || stage.kind === "attaching" || stage.kind === "reading"
    || (stage.kind === "attached" && stage.screens === null);

  useEffect(() => {
    onBusyChange?.(liveBusy);
  }, [liveBusy, onBusyChange]);

  useEffect(() => () => {
    lifetime.current++;
    const requestId = activeRead.current;
    activeRead.current = null;
    if (requestId) void cancelTiaRead(transport, requestId).catch(() => undefined);
  }, [transport]);

  const loadScreens = async (
    attachment: TiaAttachment,
    device: string,
  ): Promise<void> => {
    const owner = lifetime.current;
    const request = ++screenLoad.current;
    setStage({ kind: "attached", attachment, device, screens: null });
    setChosen(new Set());
    setFilter("");
    try {
      const screens = await listTiaScreens(transport, device);
      if (lifetime.current !== owner || screenLoad.current !== request) return;
      setStage((current) =>
        current.kind === "attached" && current.device === device
          ? { ...current, screens }
          : current,
      );
    } catch (error: unknown) {
      if (lifetime.current !== owner || screenLoad.current !== request) return;
      setProblem(errorMessage(error));
      setStage((current) =>
        current.kind === "attached" && current.device === device
          ? { ...current, screens: [] }
          : current,
      );
    }
  };

  const attach = async (processId: number): Promise<void> => {
    const owner = lifetime.current;
    screenLoad.current++;
    setStage({ kind: "attaching" });
    setProblem(null);
    try {
      const attachment = await attachToTia(transport, processId);
      if (lifetime.current !== owner) return;
      onAttachmentChange?.();
      setWarnings(attachment.warnings);
      const first = attachment.devices[0];
      if (!first) {
        setProblem("The project in TIA Portal has no WinCC Unified device.");
        setStage({ kind: "idle" });
        return;
      }
      await loadScreens(attachment, first.deviceName);
    } catch (error: unknown) {
      if (lifetime.current !== owner) return;
      setProblem(errorMessage(error));
      setStage({ kind: "idle" });
    }
  };

  const start = async (): Promise<void> => {
    const owner = lifetime.current;
    screenLoad.current++;
    setStage({ kind: "listing" });
    setProblem(null);
    setNotice(null);
    setWarnings([]);
    try {
      const portals = (await listTiaPortals(transport)).filter(
        (portal) => portal.projectPath !== null,
      );
      if (lifetime.current !== owner) return;
      const [first] = portals;
      if (!first) {
        setProblem(
          "No TIA Portal with an open project is running. Open the project in TIA Portal first.",
        );
        setStage({ kind: "idle" });
      } else if (portals.length === 1) {
        await attach(first.processId);
      } else {
        setStage({
          kind: "choosing-portal",
          portals,
          processId: first.processId,
        });
      }
    } catch (error: unknown) {
      if (lifetime.current !== owner) return;
      setProblem(errorMessage(error));
      setStage({ kind: "idle" });
    }
  };

  const read = async (screens: "all" | string[]): Promise<void> => {
    if (stage.kind !== "attached" || !stage.screens || activeRead.current !== null) return;
    const requestId = crypto.randomUUID();
    activeRead.current = requestId;
    const previous = stage;
    setStage({
      kind: "reading",
      attachment: stage.attachment,
      device: stage.device,
      screens: stage.screens,
    });
    setProgress(null);
    setCancelling(false);
    setProblem(null);
    setNotice(null);
    try {
      const result = await readFromTia(
        transport,
        requestId,
        stage.device,
        screens,
        (progress) => {
          if (activeRead.current === requestId) setProgress(progress);
        },
      );
      if (activeRead.current !== requestId) return;
      onRead(result);
      const count = result.exportedScreens.length;
      setNotice(
        `Read ${count} screen${count === 1 ? "" : "s"} from ${result.deviceName} (${result.softwareName}).`,
      );
      setWarnings(result.warnings);
      setStage({ kind: "idle" });
    } catch (error: unknown) {
      if (activeRead.current !== requestId) return;
      if (error instanceof HostError && error.code === "cancelled")
        setNotice("Read cancelled.");
      else setProblem(errorMessage(error));
      setStage(previous);
    } finally {
      if (activeRead.current === requestId) activeRead.current = null;
    }
  };

  const cancel = async (): Promise<void> => {
    const requestId = activeRead.current;
    if (requestId === null) return;
    setCancelling(true);
    try {
      const cancelled = await cancelTiaRead(transport, requestId);
      if (!cancelled && activeRead.current === requestId) setCancelling(false);
    } catch (error: unknown) {
      if (activeRead.current === requestId) {
        setProblem(errorMessage(error));
        setCancelling(false);
      }
    }
  };

  const toggle = (name: string, checked: boolean): void => {
    setChosen((current) => {
      const next = new Set(current);
      if (checked) next.add(name);
      else next.delete(name);
      return next;
    });
  };

  const busy = disabled || liveBusy;
  const view =
    stage.kind === "attached" || stage.kind === "reading" ? stage : null;
  const device = view?.attachment.devices.find(
    (candidate) => candidate.deviceName === view.device,
  );
  const search = filter.trim().toLowerCase();
  const matches = view?.screens?.filter((screen) =>
    screenLabel(screen).toLowerCase().includes(search),
  );

  return (
    <div className="tia-read">
      <button
        type="button"
        disabled={busy || stage.kind === "choosing-portal"}
        onClick={() => void start()}
      >
        {stage.kind === "listing"
          ? "Looking for TIA Portal…"
          : "Read from TIA Portal"}
      </button>
      {problem && (
        <p role="alert" className="alert">
          {problem}
        </p>
      )}
      {stage.kind === "attaching" && (
        <p role="status">
          Connecting to TIA Portal. If TIA Portal asks whether to allow access,
          answer there.
        </p>
      )}
      {notice && stage.kind !== "reading" && <p role="status">{notice}</p>}
      {warnings.length > 0 && stage.kind !== "reading" && (
        <details>
          <summary>{warnings.length} warnings from TIA Portal</summary>
          <ul>
            {warnings.map((warning, index) => (
              <li key={index}>{warning}</li>
            ))}
          </ul>
        </details>
      )}
      {stage.kind === "choosing-portal" && (
        <div className="vci-build">
          <label htmlFor="tia-portal">TIA Portal</label>
          <select
            id="tia-portal"
            value={stage.processId}
            onChange={(event) =>
              setStage({ ...stage, processId: Number(event.target.value) })
            }
          >
            {stage.portals.map((portal) => (
              <option key={portal.processId} value={portal.processId}>
                {portal.processId} · {fileName(portal.projectPath ?? "")}
              </option>
            ))}
          </select>
          <button type="button" disabled={busy} onClick={() => void attach(stage.processId)}>
            Connect
          </button>
          <button type="button" onClick={() => setStage({ kind: "idle" })}>
            Close
          </button>
        </div>
      )}
      {view && (
        <fieldset>
          <legend>
            Screens in TIA Portal · {fileName(view.attachment.projectPath)}
          </legend>
          <div className="vci-build">
            <label htmlFor="tia-device">Device</label>
            <select
              id="tia-device"
              value={view.device}
              disabled={busy}
              onChange={(event) =>
                void loadScreens(view.attachment, event.target.value)
              }
            >
              {view.attachment.devices.map((candidate) => (
                <option key={candidate.deviceName} value={candidate.deviceName}>
                  {candidate.deviceName} ({candidate.softwareName}) ·{" "}
                  {candidate.screenCount} screens
                </option>
              ))}
            </select>
          </div>
          {view.screens === null ? (
            <p role="status">Loading screens…</p>
          ) : (
            <>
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
                {matches?.map((screen) => (
                  <div className="vci-option" key={screenLabel(screen)}>
                    <label>
                      <input
                        type="checkbox"
                        checked={chosen.has(screen.name)}
                        disabled={busy}
                        onChange={(event) =>
                          toggle(screen.name, event.target.checked)
                        }
                      />
                      <span>
                        <strong>{screen.name}</strong>
                        {screen.group && <small>{screen.group}</small>}
                      </span>
                    </label>
                  </div>
                ))}
              </div>
              <div className="vci-build">
                <button
                  type="button"
                  disabled={busy || chosen.size === 0}
                  onClick={() => void read([...chosen])}
                >
                  Read {chosen.size} selected screen
                  {chosen.size === 1 ? "" : "s"}
                </button>
                <button
                  type="button"
                  disabled={busy || view.screens.length === 0}
                  onClick={() => void read("all")}
                >
                  Read whole device (
                  {device?.screenCount ?? view.screens.length} screens)
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setStage({ kind: "idle" })}
                >
                  Close
                </button>
              </div>
              <small className="muted">
                Screens shown in a chosen screen are read with it. Each screen
                takes about 3 seconds.
              </small>
            </>
          )}
          {stage.kind === "reading" && (
            <div className="vci-build">
              <span role="status">{stepText(progress)}</span>
              <button
                type="button"
                disabled={cancelling}
                onClick={() => void cancel()}
              >
                {cancelling ? "Cancelling…" : "Cancel"}
              </button>
            </div>
          )}
        </fieldset>
      )}
    </div>
  );
}
