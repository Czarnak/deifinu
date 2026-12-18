import { useEffect, useState } from "react";
import type { DoctorState } from "../store";
import { strings } from "../strings";
import {
  copyDiagnostics,
  isDoctorCheck,
  isDiagnosticReportingEnabled,
  reportProblem,
  type DoctorCheck,
  type DoctorStatus,
} from "../transport/hostApi";
import type { HostTransport } from "../transport";

const text = strings.systemCheck;

const desktopChecks = ["os", "webview2"] as const;
const readinessGroups = [
  { name: "desktop", checkIds: desktopChecks },
  { name: "offline", checkIds: desktopChecks },
  { name: "compiled", checkIds: ["rdf2xml"] },
  { name: "live", checkIds: ["netfx48", "tia-v21", "openness-assemblies", "openness-group"] },
] as const;

function statusMessage(state: DoctorState, checks: readonly DoctorCheck[]): string {
  if (state.status === "error") return ""; // the alert covers it
  if (state.status !== "ready") return text.running;
  const count = (status: "fail" | "warn") =>
    checks.filter((check) => check.status === status).length;
  return text.finished(count("fail"), count("warn"));
}

function readinessStatus(checks: readonly DoctorCheck[], expectedCount: number): DoctorStatus | "incomplete" {
  if (checks.some(({ status }) => status === "fail")) return "fail";
  if (checks.length < expectedCount) return "incomplete";
  return checks.some(({ status }) => status === "warn") ? "warn" : "pass";
}

function ReadinessGroups({ checks }: { checks: readonly DoctorCheck[] }) {
  const byId = new Map(checks.map((check) => [check.id, check]));
  return readinessGroups.map(({ name, checkIds }) => {
    const featureChecks = checkIds.map((id) => byId.get(id)).filter((check) => check !== undefined);
    const status = readinessStatus(featureChecks, checkIds.length);
    const headingId = `system-check-${name}-heading`;
    const { heading, description } = text.groups[name];
    return (
      <section key={name} aria-labelledby={headingId}>
        <h3 id={headingId}>{heading}</h3>
        <p><span className={`status status-${status}`}>{text.readiness[status]}</span>{" "}{description}</p>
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
      </section>
    );
  });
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
        <button type="button" disabled={pending} onClick={() => void run("copy")}>
          {text.copyDiagnostics}
        </button>
        {reportingHost === transport && (
          <button type="button" disabled={pending} onClick={() => void run("report")}>
            {text.reportProblem}
          </button>
        )}
      </div>
      <div role="status">{notice}</div>
    </>
  );
}

/** The desktop app's `host.doctor` results: what this computer is ready for and how to fix the rest. */
export function SystemCheck({ state, transport }: { state: DoctorState; transport?: HostTransport }) {
  const checks = state.status === "ready" ? state.checks.filter(isDoctorCheck) : [];
  return (
    <section aria-labelledby="system-check-heading">
      <h2 id="system-check-heading">{text.heading}</h2>
      {/* Always in the page, so screen readers announce changes to it. */}
      <p role="status">{statusMessage(state, checks)}</p>
      {state.status === "error" && (
        <p role="alert" className="alert">
          {text.failed(state.message)}
        </p>
      )}
      {state.status === "ready" && <ReadinessGroups checks={checks} />}
      {transport?.mode === "desktop" && <DiagnosticActions transport={transport} />}
    </section>
  );
}
