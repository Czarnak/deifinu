import { useEffect, useRef, useState } from "react";
import type { DoctorState } from "../store";
import { strings } from "../strings";
import {
  cancelTiaIntegration,
  checkTiaIntegration,
  copyDiagnostics,
  isDoctorCheck,
  isDiagnosticReportingEnabled,
  openOfflineHelp,
  reportProblem,
  type DoctorCheck,
  type DoctorStatus,
  type TiaIntegrationResult,
} from "../transport/hostApi";
import { HostError, type HostTransport } from "../transport";

const text = strings.systemCheck;

const desktopChecks = ["os", "webview2"] as const;
const liveChecks = ["netfx48", "tia-v21", "openness-assemblies", "openness-group"] as const;
const readinessGroups = [
  { name: "desktop", checkIds: desktopChecks },
  { name: "offline", checkIds: desktopChecks },
  { name: "live", checkIds: liveChecks },
] as const;

export type SystemCheckFeature = "live";

export function hasLivePrerequisiteIssue(checks: readonly DoctorCheck[]): boolean {
  return checks.some((check) =>
    isDoctorCheck(check) && liveChecks.some((id) => id === check.id) && check.status !== "pass");
}

function readinessStatus(checks: readonly DoctorCheck[], required: readonly string[]): DoctorStatus | "incomplete" {
  if (checks.some(({ status }) => status === "fail")) return "fail";
  if (!required.every((id) => checks.some((check) => check.id === id))) return "incomplete";
  return checks.some(({ status }) => status === "warn") ? "warn" : "pass";
}

function statusMessage(state: DoctorState, checks: readonly DoctorCheck[]): string {
  if (state.status === "error") return ""; // the alert covers it
  if (state.status !== "ready") return text.running;
  const desktop = checks.filter((check) => desktopChecks.some((id) => id === check.id));
  return text.finished[readinessStatus(desktop, desktopChecks)];
}

function ReadinessGroups({ checks, checking }: { checks: readonly DoctorCheck[]; checking: boolean }) {
  return readinessGroups.map(({ name, checkIds }) => {
    const featureChecks = checks.filter((check) => checkIds.some((id) => id === check.id));
    const result = checking ? "checking" : readinessStatus(featureChecks, checkIds);
    const status = name === "live" && (result === "fail" || result === "warn") ? "optional" : result;
    const headingId = `system-check-${name}-heading`;
    const { heading, description } = text.groups[name];
    return (
      <section key={name} aria-labelledby={headingId}>
        <details data-system-check-feature={name}>
          <summary>
            <h3 id={headingId}>{heading}{" "}<span className={`status status-${status}`}>{text.readiness[status]}</span></h3>
          </summary>
          <p>{description}</p>
          {name !== "offline" && featureChecks.length > 0 && (
            <ul className="cards">
              {featureChecks.map((check) => (
                <li key={check.id}>
                  <span className={`status status-${check.status}`}>{text.status[check.status]}</span>{" "}
                  <strong>{check.title}</strong>
                  <p>{check.detail}</p>
                  {check.fix && <p>{text.fix(check.fix)}</p>}
                </li>
              ))}
            </ul>
          )}
        </details>
      </section>
    );
  });
}

const probeText = text.tiaProbe;

type ProbeStatus =
  | { kind: "running"; cancel: "available" | "requested" | "failed" }
  | { kind: "error"; message: string }
  | { kind: "result"; value: TiaIntegrationResult };

interface ActiveProbe {
  transport: HostTransport;
  id: string;
  cancelRequested: boolean;
}

function ProbeSummary({ status }: { status: ProbeStatus | undefined }) {
  if (!status) return probeText.idle;
  if (status.kind === "running") {
    if (status.cancel === "requested") return probeText.cancelling;
    return status.cancel === "failed" ? probeText.cancelFailed : probeText.running;
  }
  if (status.kind === "error") return status.message;

  const { worker, openness, eligibleProjects, headlessInstances } = status.value;
  const discovery = openness === "eligible" ? probeText.eligible(eligibleProjects) : probeText.openness[openness];
  return (
    <dl>
      <div><dt>{probeText.workerLabel}</dt><dd>{probeText.worker[worker]}</dd></div>
      <div>
        <dt>{probeText.opennessLabel}</dt>
        <dd>{discovery}{headlessInstances > 0 && ` ${probeText.headless(headlessInstances)}`}</dd>
      </div>
    </dl>
  );
}

function TiaIntegrationProbe({ transport }: { transport: HostTransport }) {
  const active = useRef<ActiveProbe | null>(null);
  const [record, setRecord] = useState<{ transport: HostTransport; status: ProbeStatus }>();
  const status = record?.transport === transport ? record.status : undefined;
  const running = status?.kind === "running";
  const update = (next: ProbeStatus) => setRecord({ transport, status: next });

  useEffect(() => () => {
    const request = active.current;
    if (request?.transport !== transport) return;
    active.current = null;
    if (!request.cancelRequested) void cancelTiaIntegration(transport, request.id).catch(() => undefined);
  }, [transport]);

  async function start(): Promise<void> {
    if (active.current) return;
    const request: ActiveProbe = { transport, id: crypto.randomUUID(), cancelRequested: false };
    active.current = request;
    update({ kind: "running", cancel: "available" });
    try {
      const value = await checkTiaIntegration(transport, request.id);
      if (active.current !== request) return;
      update(value ? { kind: "result", value } : { kind: "error", message: probeText.invalidResult });
    } catch (error) {
      if (active.current !== request) return;
      let message: string = probeText.failed;
      if (error instanceof HostError && error.code === "workspace-busy") message = probeText.busy;
      if (error instanceof HostError && error.code === "timeout") {
        message = probeText.timedOut;
        if (!request.cancelRequested) void cancelTiaIntegration(transport, request.id).catch(() => undefined);
      }
      update({ kind: "error", message });
    } finally {
      if (active.current === request) active.current = null;
    }
  }

  async function cancel(): Promise<void> {
    const request = active.current;
    if (!request || request.transport !== transport || request.cancelRequested) return;
    request.cancelRequested = true;
    update({ kind: "running", cancel: "requested" });
    const accepted = await cancelTiaIntegration(transport, request.id).catch(() => false);
    if (active.current === request && !accepted) {
      request.cancelRequested = false;
      update({ kind: "running", cancel: "failed" });
    }
  }

  return (
    <section aria-labelledby="tia-integration-probe-heading">
      <h3 id="tia-integration-probe-heading">{probeText.heading}</h3>
      <p>{probeText.description}</p>
      <div className="system-check-actions">
        <button type="button" className="btn-secondary" disabled={running} onClick={() => void start()}>{probeText.check}</button>
        {running && (
          <button type="button" disabled={status.cancel === "requested"} onClick={() => void cancel()}>{probeText.cancel}</button>
        )}
      </div>
      <div role="status" aria-atomic="true"><ProbeSummary status={status} /></div>
    </section>
  );
}

function DiagnosticActions({ transport }: { transport: HostTransport }) {
  const [reportingHost, setReportingHost] = useState<HostTransport | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let active = true;
    void isDiagnosticReportingEnabled(transport).then(
      (enabled) => {
        if (active) setReportingHost(enabled ? transport : null);
      },
      () => {
        if (active) setReportingHost(null);
      },
    );
    return () => { active = false; };
  }, [transport]);

  async function run(action: "copy" | "report"): Promise<void> {
    const copying = action === "copy";
    setPending(true);
    setNotice(copying ? text.copyingDiagnostics : text.preparingReport);
    try {
      if (copying) {
        setNotice(await copyDiagnostics(transport) ? text.diagnosticsCopied : text.diagnosticsCopyFailed);
      } else {
        setNotice(text.reportOutcome[await reportProblem(transport)]);
      }
    } catch {
      setNotice(copying ? text.diagnosticsCopyFailed : text.reportOutcome.unavailable);
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <div className="system-check-actions">
        <button type="button" className="btn-secondary" disabled={pending} onClick={() => void run("copy")}>
          {text.copyDiagnostics}
        </button>
        {reportingHost === transport && (
          <button type="button" className="btn-secondary" disabled={pending} onClick={() => void run("report")}>
            {text.reportProblem}
          </button>
        )}
      </div>
      <div role="status">{notice}</div>
    </>
  );
}

function SystemCheckActions({ transport, checking, onRerun, onContinue, onExample }: {
  transport: HostTransport;
  checking: boolean;
  onRerun: () => void;
  onContinue: () => void;
  onExample?: (() => void) | undefined;
}) {
  const [openingHelp, setOpeningHelp] = useState(false);
  const [helpStatus, setHelpStatus] = useState("");

  async function help(): Promise<void> {
    setOpeningHelp(true);
    setHelpStatus(text.helpOpening);
    try {
      setHelpStatus(await openOfflineHelp(transport) ? text.helpOpened : text.helpUnavailable);
    } catch {
      setHelpStatus(text.helpUnavailable);
    } finally {
      setOpeningHelp(false);
    }
  }

  return (
    <>
      <div className="system-check-actions">
        <button id="system-check-continue" type="button" className={onExample ? "btn-secondary" : undefined} onClick={onContinue}>
          {text.continue}
        </button>
        {onExample && <button type="button" onClick={onExample}>{strings.open.exampleButton}</button>}
        <button type="button" className="btn-secondary" disabled={checking} onClick={onRerun}>{text.rerun}</button>
        <button type="button" className="btn-secondary" disabled={openingHelp} onClick={() => void help()}>{text.help}</button>
      </div>
      <div role="status">{helpStatus}</div>
    </>
  );
}

/** The desktop app's `host.doctor` results: what this computer is ready for and how to fix the rest. */
export function SystemCheck({ state, transport, firstRun = false, onRerun, onContinue, onExample }: {
  state: DoctorState;
  transport?: HostTransport;
  firstRun?: boolean;
  onRerun?: () => void;
  onContinue?: () => void;
  onExample?: () => void;
}) {
  const checks = state.status === "ready" ? state.checks.filter(isDoctorCheck) : [];
  const checking = state.status === "idle" || state.status === "loading";
  return (
    <section className="system-check" aria-labelledby="system-check-heading">
      <h2 id="system-check-heading">{text.heading}</h2>
      {firstRun && <p>{text.welcome}</p>}
      {/* Always in the page, so screen readers announce changes to it. */}
      <p role="status">{statusMessage(state, checks)}</p>
      {state.status === "error" && (
        <p role="alert" className="alert">
          {text.failed(state.message)}
        </p>
      )}
      {transport?.mode === "desktop" && onRerun && onContinue && (
        <SystemCheckActions transport={transport} checking={checking} onRerun={onRerun} onContinue={onContinue}
          onExample={firstRun ? onExample : undefined} />
      )}
      <ReadinessGroups checks={checks} checking={checking} />
      {transport?.mode === "desktop" && (
        <>
          <TiaIntegrationProbe transport={transport} />
          <DiagnosticActions transport={transport} />
        </>
      )}
    </section>
  );
}
