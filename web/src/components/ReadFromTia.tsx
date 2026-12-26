import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { errorMessage } from "../errorMessage";
import { HostError, type HostProgress, type HostTransport } from "../transport";
import {
  attachToTia,
  cancelTiaRead,
  compileInTia,
  disconnectTia,
  getTiaConnectionStatus,
  listTiaPortals,
  listTiaScreens,
  readFromTia,
  subscribeToTiaConnection,
  type TiaAttachment,
  type TiaCompile,
  type TiaConnectionStatus,
  type TiaPortal,
  type TiaRead,
  type TiaScreen,
} from "../transport/tiaLive";

interface ReadFromTiaProps {
  transport: HostTransport;
  /** True while the surrounding workspace view is busy. */
  disabled: boolean;
  workspaceId?: string | undefined;
  /** The live device the current workspace was read from, if any: a save after compiling re-reads it. */
  liveTarget?: { projectPath: string; deviceName: string } | null;
  onWorkspaceOffline?: (workspaceId: string) => void;
  onBusyChange?: (busy: boolean) => void;
  onRead: (read: TiaRead) => void;
}

/** A device of the attached project whose screens are loaded. */
interface DeviceView {
  attachment: TiaAttachment;
  device: string;
  screens: TiaScreen[];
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
  | ({ kind: "reading" } & DeviceView)
  | ({ kind: "compiling" } & DeviceView);

interface LastRead {
  attachment: TiaAttachment;
  workspaceId: string;
  deviceName: string;
  screens: "all" | string[];
}

/** Compiler messages shown for a compile without errors; a failed compile shows all of them. */
const shownMessages = 10;
const saveChoiceKey = "deifinu.tia.saveAfterCompile";
const tiaStatusRefreshMs = 5_000;
const refreshLost =
  "The connection to TIA Portal was lost. Deifinu could not refresh the screens. Read them again after reconnecting.";

/** The last "save after compiling" choice; off the first time (Q65d). */
function rememberedSaveChoice(): boolean {
  try {
    return localStorage.getItem(saveChoiceKey) === "true";
  } catch {
    return false;
  }
}

function rememberSaveChoice(save: boolean): void {
  try {
    localStorage.setItem(saveChoiceKey, String(save));
  } catch {
    // Without storage the choice is not remembered; the compile itself is unaffected.
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function compileSummary(result: TiaCompile): string {
  const seconds = (result.durationMs / 1000).toFixed(1);
  return (
    `Compiled ${result.deviceName} (${result.softwareName}) in ${seconds} s: ${result.state}, ` +
    `${plural(result.errorCount, "error")}, ${plural(result.warningCount, "warning")}.`
  );
}

function fileName(path: string): string {
  return path.split(/[\\/]/).at(-1) ?? path;
}

function screenLabel(screen: TiaScreen): string {
  return screen.group ? `${screen.group}/${screen.name}` : screen.name;
}

function stepText(progress: HostProgress | null, waiting: string): string {
  if (!progress) return waiting;
  const step =
    progress.total === null
      ? `${progress.done + 1}`
      : `${progress.done + 1}/${progress.total}`;
  return progress.message ? `${step}: ${progress.message}` : step;
}

/** "Read from TIA": attach to a running TIA Portal, choose a device's screens, export them live. */
export function ReadFromTia({
  transport,
  disabled,
  workspaceId,
  liveTarget = null,
  onWorkspaceOffline,
  onBusyChange,
  onRead,
}: ReadFromTiaProps) {
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [progress, setProgress] = useState<HostProgress | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [attached, setAttached] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [finishingOfflineRead, setFinishingOfflineRead] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [confirmingCompile, setConfirmingCompile] = useState(false);
  const [saveAfterCompile, setSaveAfterCompile] =
    useState(rememberedSaveChoice);
  const [compiled, setCompiled] = useState<{
    result: TiaCompile;
    save: boolean;
  } | null>(null);
  const [displayedRequest, setDisplayedRequest] = useState<string | null>(null);
  const receivedOutcome = useRef(false);

  // WebView2 posting succeeds before React has committed the outcome. Keep the desktop
  // reservation until this effect runs, including for a refusal or a failed compile.
  useEffect(() => {
    if (displayedRequest === null) return;
    void transport.request("host.tia.resultDisplayed", { requestId: displayedRequest })
      .catch(() => undefined); // The desktop reports unconfirmed delivery independently.
  }, [displayedRequest, transport]);
  const activeRead = useRef<string | null>(null);
  const liveAction = useRef<"compiling" | "refreshing" | null>(null);
  const interruptedCompile = useRef<number | null>(null);
  useLayoutEffect(() => {
    interruptedCompile.current = null;
  }, [workspaceId]);
  const pendingOfflineRead = useRef<{ requestId: string; workspaceId: string } | null>(null);
  const lastRead = useRef<LastRead | null>(null);
  const lifetime = useRef(0);
  const screenLoad = useRef(0);
  const connection = useRef({ revision: -1, attached: false });
  const refreshConnection = useRef<(() => void) | null>(null);
  const disconnectRequest = useRef<symbol | null>(null);
  const readButton = useRef<HTMLButtonElement>(null);
  const disconnectButton = useRef<HTMLButtonElement>(null);
  const devicePanel = useRef<HTMLFieldSetElement>(null);
  const restoreFocus = useRef(false);
  const liveBusy =
    disconnecting ||
    finishingOfflineRead ||
    stage.kind === "listing" ||
    stage.kind === "attaching" ||
    stage.kind === "reading" ||
    stage.kind === "compiling" ||
    (stage.kind === "attached" && stage.screens === null);

  useLayoutEffect(() => {
    onBusyChange?.(liveBusy);
  }, [liveBusy, onBusyChange]);

  const updateConnection = (status: TiaConnectionStatus): void => {
    const previous = connection.current;
    if (status.revision <= previous.revision) return;
    const isAttached = status.attachment === "attached";
    connection.current = { revision: status.revision, attached: isAttached };
    setAttached(isAttached);
    if (status.offlineWorkspaceId !== null) {
      if (lastRead.current?.workspaceId === status.offlineWorkspaceId) lastRead.current = null;
      onWorkspaceOffline?.(status.offlineWorkspaceId);
    }
    if (isAttached || (!previous.attached && status.attachment !== "lost")) return;

    const focused = document.activeElement;
    if (focused === disconnectButton.current || devicePanel.current?.contains(focused)) {
      restoreFocus.current = true;
    }
    const interrupted = liveAction.current;
    if (interrupted === "compiling") interruptedCompile.current = lifetime.current;
    lifetime.current++;
    // A reply may be queued in React but not committed when the loss arrives.
    const retainOutcome = status.attachment === "lost" && receivedOutcome.current;
    liveAction.current = null;
    if (activeRead.current !== null && status.offlineWorkspaceId !== null &&
        (interrupted !== "refreshing" || status.offlineWorkspaceId !== workspaceId)) {
      pendingOfflineRead.current = {
        requestId: activeRead.current,
        workspaceId: status.offlineWorkspaceId,
      };
      setFinishingOfflineRead(true);
    }
    activeRead.current = null;
    lastRead.current = null;
    setStage({ kind: "idle" });
    setChosen(new Set());
    setFilter("");
    setProgress(null);
    setCancelling(false);
    if (!retainOutcome) setCompiled(null);
    setConfirmingCompile(false);
    setWarnings([]);
    const lost = status.attachment === "lost";
    if (interrupted === "compiling") {
      setProblem("The connection to TIA Portal was lost. The compile result is unknown. Check the project in TIA Portal before retrying.");
      setNotice(null);
      return;
    }
    if (interrupted === "refreshing") {
      setProblem(refreshLost);
      setNotice("Compiled and saved.");
      return;
    }
    if (retainOutcome) {
      setProblem((current) => current ?? "The connection to TIA Portal was lost.");
      return;
    }
    setProblem(lost ? "The connection to TIA Portal was lost." : null);
    setNotice(lost ? null : "Disconnected from TIA Portal.");
  };

  const onConnectionNotice = useEffectEvent(updateConnection);
  useEffect(() => {
    if (transport.mode !== "desktop") return;
    let active = true;
    let checking = false;
    const receive = (status: TiaConnectionStatus | null): void => {
      if (active && status) onConnectionNotice(status);
    };
    const unsubscribe = subscribeToTiaConnection(transport, receive);
    const refresh = (): void => {
      if (!active || checking) return;
      checking = true;
      const connectionAtRequest = connection.current;
      void getTiaConnectionStatus(transport).then((status) => {
        if (connection.current === connectionAtRequest) receive(status);
      }, () => undefined).finally(() => { checking = false; });
    };
    refreshConnection.current = refresh;
    refresh();
    return () => {
      active = false;
      unsubscribe?.();
      refreshConnection.current = null;
      connection.current = { revision: -1, attached: false };
      disconnectRequest.current = null;
      pendingOfflineRead.current = null;
      liveAction.current = null;
      interruptedCompile.current = null;
      lifetime.current += 1;
      const requestId = activeRead.current;
      activeRead.current = null;
      if (requestId)
        void cancelTiaRead(transport, requestId).catch(() => undefined);
    };
  }, [transport]);

  useEffect(() => {
    if (!attached || transport.mode !== "desktop") return;
    const timer = window.setInterval(() => refreshConnection.current?.(), tiaStatusRefreshMs);
    return () => window.clearInterval(timer);
  }, [attached, transport]);

  const busy = disabled || liveBusy;
  useEffect(() => {
    if (!busy && restoreFocus.current) {
      restoreFocus.current = false;
      (attached ? disconnectButton : readButton).current?.focus();
    }
  }, [busy, attached]);

  const loadScreens = async (
    attachment: TiaAttachment,
    device: string,
  ): Promise<void> => {
    const owner = lifetime.current;
    const request = ++screenLoad.current;
    setStage({ kind: "attached", attachment, device, screens: null });
    receivedOutcome.current = false;
    setChosen(new Set());
    setFilter("");
    setConfirmingCompile(false);
    setCompiled(null);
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

  const matchesWorkspace = (last: LastRead): boolean =>
    (workspaceId === undefined || last.workspaceId === workspaceId) &&
    liveTarget?.projectPath === last.attachment.projectPath &&
    liveTarget.deviceName === last.deviceName;

  const attach = async (processId: number, projectPath: string | null | undefined): Promise<void> => {
    // Attaching again demotes the previous export to an offline workspace, even for
    // the same portal. Reuse its active session but always reload the screen list.
    const last = lastRead.current;
    if (last && matchesWorkspace(last) && connection.current.attached &&
        !last.attachment.isModified && last.attachment.processId === processId &&
        last.attachment.projectPath === projectPath) {
      await loadScreens(last.attachment, last.deviceName);
      return;
    }
    const owner = lifetime.current;
    screenLoad.current++;
    setStage({ kind: "attaching" });
    setProblem(null);
    try {
      const attachment = await attachToTia(transport, processId);
      if (lifetime.current !== owner) return;
      connection.current = { ...connection.current, attached: true };
      setAttached(true);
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
    receivedOutcome.current = false;
    interruptedCompile.current = null;
    const owner = lifetime.current;
    screenLoad.current++;
    setStage({ kind: "listing" });
    setProblem(null);
    setNotice(null);
    setWarnings([]);
    setCompiled(null);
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
        await attach(first.processId, first.projectPath);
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

  /** Reads from TIA Portal; `before` (such as "Compiled and saved.") leads every notice of this read. */
  const runRead = async (
    from: DeviceView,
    screens: "all" | string[],
    before?: string,
  ): Promise<void> => {
    if (activeRead.current !== null) return;
    const requestId = crypto.randomUUID();
    activeRead.current = requestId;
    if (before) liveAction.current = "refreshing";
    const lead = (text: string): string =>
      before ? `${before} ${text}` : text;
    setStage({ kind: "reading", ...from });
    setProgress(null);
    setCancelling(false);
    setProblem(null);
    setNotice(before ?? null);
    try {
      const result = await readFromTia(
        transport,
        requestId,
        from.device,
        screens,
        (progress) => {
          if (activeRead.current === requestId) setProgress(progress);
        },
      );
      if (activeRead.current !== requestId) {
        const published = pendingOfflineRead.current;
        if (published?.requestId === requestId && published.workspaceId === result.workspace.workspaceId) {
          onRead({ ...result, workspace: { ...result.workspace, liveTarget: null } });
          if (before) setProblem("The connection to TIA Portal was lost. The refreshed screens are available offline.");
        }
        return;
      }
      onRead(result);
      lastRead.current = {
        attachment: from.attachment,
        workspaceId: result.workspace.workspaceId,
        deviceName: result.deviceName,
        screens,
      };
      const count = result.exportedScreens.length;
      setNotice(
        lead(
          `Read ${plural(count, "screen")} from ${result.deviceName} (${result.softwareName}).`,
        ),
      );
      setWarnings(result.warnings);
      setStage({ kind: "idle" });
    } catch (error: unknown) {
      if (activeRead.current !== requestId) return;
      if (error instanceof HostError && error.code === "cancelled")
        setNotice(lead("Read cancelled."));
      else setProblem(before ? `Deifinu could not refresh the screens. ${errorMessage(error)}` : errorMessage(error));
      setStage({ kind: "attached", ...from });
    } finally {
      if (activeRead.current === requestId) {
        activeRead.current = null;
        liveAction.current = null;
      }
      if (pendingOfflineRead.current?.requestId === requestId) {
        pendingOfflineRead.current = null;
        setFinishingOfflineRead(false);
      }
    }
  };

  const read = (screens: "all" | string[]): void => {
    if (stage.kind !== "attached" || !stage.screens) return;
    const { attachment, device } = stage;
    void runRead({ attachment, device, screens: stage.screens }, screens);
  };

  /** After a save, the read that made the current workspace, when it was this device of this project (Q65e). */
  const readAgain = (
    from: DeviceView,
    compiledDevice: string,
  ): LastRead | null => {
    const last = lastRead.current;
    return last &&
      last.attachment.processId === from.attachment.processId &&
      last.attachment.projectPath === from.attachment.projectPath &&
      last.deviceName === compiledDevice &&
      matchesWorkspace(last)
      ? last
      : null;
  };

  const compile = async (): Promise<void> => {
    if (
      stage.kind !== "attached" ||
      !stage.screens ||
      activeRead.current !== null
    )
      return;
    const owner = lifetime.current;
    const save = saveAfterCompile;
    const requestId = crypto.randomUUID();
    const from: DeviceView = {
      attachment: stage.attachment,
      device: stage.device,
      screens: stage.screens,
    };
    setConfirmingCompile(false);
    setCompiled(null);
    setProblem(null);
    setNotice(null);
    setProgress(null);
    setStage({ kind: "compiling", ...from });
    liveAction.current = "compiling";
    receivedOutcome.current = false;
    try {
      const result = await compileInTia(
        transport,
        requestId,
        from.device,
        save,
        (progress) => {
          if (lifetime.current === owner) setProgress(progress);
        },
      );
      const disconnected = lifetime.current !== owner;
      if (disconnected && interruptedCompile.current !== owner) return;
      liveAction.current = null;
      setCompiled({ result, save });
      receivedOutcome.current = true;
      setDisplayedRequest(requestId);
      setWarnings(result.warnings);
      if (disconnected) {
        // A worker can exit after saving and post loss before its final response.
        // Report the result in the interrupted view without reattaching it.
        setNotice(result.saved ? "Compiled and saved." : null);
        setProblem(result.saved
          ? refreshLost
          : "The connection to TIA Portal was lost.");
        return;
      }
      const after: DeviceView = {
        ...from,
        attachment: {
          ...from.attachment,
          isModified: result.saved
            ? false
            : result.isModified || result.becameModified,
        },
      };
      setStage({ kind: "attached", ...after });
      if (!result.saved) {
        if (after.attachment.isModified) lastRead.current = null;
        return;
      }
      const again = readAgain(after, result.deviceName);
      if (again) await runRead(after, again.screens, "Compiled and saved.");
      else setNotice("Compiled and saved.");
    } catch (error: unknown) {
      if (lifetime.current !== owner) {
        // The worker can report attachment loss before returning its failed reply.
        // Acknowledge the uncertainty already shown without changing the new workspace.
        if (interruptedCompile.current === owner) setDisplayedRequest(requestId);
        return;
      }
      liveAction.current = null;
      receivedOutcome.current = true;
      const uncertain = error instanceof HostError &&
        (error.code.startsWith("worker_") || ["session_lost", "timeout", "disposed", "internal_error"].includes(error.code));
      setProblem(uncertain
        ? `The compile result is unknown. Check the project in TIA Portal before retrying. ${errorMessage(error)}`
        : errorMessage(error));
      setDisplayedRequest(requestId);
      const refused =
        error instanceof HostError && error.code === "project_modified";
      if (refused || uncertain) lastRead.current = null;
      setStage({
        kind: "attached",
        ...from,
        attachment: refused
          ? { ...from.attachment, isModified: true }
          : from.attachment,
      });
    }
  };

  const chooseSave = (save: boolean): void => {
    setSaveAfterCompile(save);
    rememberSaveChoice(save);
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

  const disconnect = async (): Promise<void> => {
    if (busy || !attached || disconnectRequest.current !== null) return;
    const request = Symbol();
    const revision = connection.current.revision;
    disconnectRequest.current = request;
    if (document.activeElement === disconnectButton.current) restoreFocus.current = true;
    setDisconnecting(true);
    setProblem(null);
    try {
      const status = await disconnectTia(transport);
      if (disconnectRequest.current !== request) return;
      if (status) updateConnection(status);
      else if (connection.current.revision === revision) {
        setProblem("TIA Portal did not confirm the disconnection.");
      }
    } catch (error: unknown) {
      if (disconnectRequest.current === request && connection.current.revision === revision) {
        setProblem(errorMessage(error));
      }
    } finally {
      if (disconnectRequest.current === request) {
        disconnectRequest.current = null;
        setDisconnecting(false);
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

  const view =
    stage.kind === "attached" ||
    stage.kind === "reading" ||
    stage.kind === "compiling"
      ? stage
      : null;
  const saveRefused = saveAfterCompile && view?.attachment.isModified === true;
  const compileResult = compiled?.result;
  const messages =
    compileResult?.state === "Error"
      ? compileResult.messages
      : compileResult?.messages.slice(0, shownMessages);
  const moreMessages = compileResult
    ? compileResult.messages.length - (messages?.length ?? 0)
    : 0;
  const device = view?.attachment.devices.find(
    (candidate) => candidate.deviceName === view.device,
  );
  const search = filter.trim().toLowerCase();
  const matches = view?.screens?.filter((screen) =>
    screenLabel(screen).toLowerCase().includes(search),
  );

  return (
    <div className="tia-read">
      <div className="vci-build">
        <button
          ref={readButton}
          type="button"
          disabled={busy || stage.kind === "choosing-portal"}
          onClick={() => void start()}
        >
          {stage.kind === "listing"
            ? "Looking for TIA Portal…"
            : "Read from TIA Portal"}
        </button>
        {attached && (
          <button
            ref={disconnectButton}
            type="button"
            disabled={busy}
            onClick={() => void disconnect()}
          >
            {disconnecting ? "Disconnecting from TIA…" : "Disconnect from TIA"}
          </button>
        )}
      </div>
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
      {notice && <p role="status">{notice}</p>}
      {compiled && compileResult && stage.kind !== "compiling" && (
        <div className="tia-compile-result">
          <p>{compileSummary(compileResult)}</p>
          {compileResult.notSavedReason && (
            <p role="alert" className="alert">
              {compileResult.notSavedReason}
            </p>
          )}
          {!compiled.save && compileResult.state !== "Error" && (
            <p>Save the project in TIA Portal so Deifinu reads this compile.</p>
          )}
          {messages && messages.length > 0 && (
            <ul className="tia-compile-messages">
              {messages.map((message, index) => (
                <li key={index} style={{ paddingLeft: `${message.depth}em` }}>
                  <strong>{message.state}</strong> {message.path}
                  {message.description && `: ${message.description}`}
                </li>
              ))}
            </ul>
          )}
          {(moreMessages > 0 || compileResult.messagesTruncated) && (
            <small className="muted">
              {moreMessages > 0 && `${plural(moreMessages, "more message")}. `}
              See the compiler output in TIA Portal for all of them.
            </small>
          )}
        </div>
      )}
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
          <button
            type="button"
            disabled={busy}
            onClick={() => void attach(stage.processId,
              stage.portals.find((portal) => portal.processId === stage.processId)?.projectPath)}
          >
            Connect
          </button>
          <button type="button" onClick={() => setStage({ kind: "idle" })}>
            Close
          </button>
        </div>
      )}
      {view && (
        <fieldset ref={devicePanel}>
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
                  disabled={busy || confirmingCompile}
                  onClick={() => setConfirmingCompile(true)}
                >
                  Compile device…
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
          {confirmingCompile && stage.kind === "attached" && (
            <div className="tia-compile-confirm">
              <p>
                Compile {view.device} ({device?.softwareName ?? view.device}) in{" "}
                {fileName(view.attachment.projectPath)}? The compile covers the
                device&apos;s hardware configuration and HMI software, and TIA
                Portal marks the project modified. A large device can keep TIA
                Portal busy for minutes.
              </p>
              <label>
                <input
                  type="checkbox"
                  checked={saveAfterCompile}
                  onChange={(event) => chooseSave(event.target.checked)}
                />
                Save the project after compiling
              </label>
              {saveRefused && (
                <p role="alert" className="alert">
                  The project has unsaved changes, so Deifinu will not save it.
                  Save or discard your changes in TIA Portal first, then choose
                  Read from TIA Portal again to reconnect, or compile without
                  saving.
                </p>
              )}
              <div className="vci-build">
                <button
                  type="button"
                  disabled={busy || saveRefused}
                  onClick={() => void compile()}
                >
                  Compile
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmingCompile(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
          {stage.kind === "compiling" && (
            <div className="vci-build">
              <span role="status">
                {stepText(progress, `Compiling ${stage.device}…`)}
              </span>
              <button
                type="button"
                disabled
                aria-describedby="tia-compile-note"
              >
                Cancel
              </button>
              <small id="tia-compile-note" className="muted">
                A running compile can&apos;t be stopped.
              </small>
            </div>
          )}
          {stage.kind === "reading" && (
            <div className="vci-build">
              <span role="status">
                {stepText(progress, "Reading from TIA Portal…")}
              </span>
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
