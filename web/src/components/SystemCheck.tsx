import { useEffect, useState } from "react";
import type { DoctorState } from "../store";
import { strings } from "../strings";
import {
  copyDiagnostics,
  isDiagnosticReportingEnabled,
  reportProblem,
} from "../transport/hostApi";
import type { HostTransport } from "../transport";

const text = strings.systemCheck;

function statusMessage(state: DoctorState): string {
  if (state.status === "error") return ""; // the alert covers it
  if (state.status !== "ready") return text.running;
  const count = (status: "fail" | "warn") =>
    state.checks.filter((check) => check.status === status).length;
  return text.finished(count("fail"), count("warn"));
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
  return (
    <section aria-labelledby="system-check-heading">
      <h2 id="system-check-heading">{text.heading}</h2>
      {/* Always in the page, so screen readers announce changes to it. */}
      <p role="status">{statusMessage(state)}</p>
      {state.status === "error" && (
        <p role="alert" className="alert">
          {text.failed(state.message)}
        </p>
      )}
      {state.status === "ready" && (
        <ul className="cards">
          {state.checks.map((check) => (
            <li key={check.id}>
              <span className={`status status-${check.status}`}>
                {text.status[check.status]}
              </span>{" "}
              <strong>{check.title}</strong>
              <p>{check.detail}</p>
              {check.fix && <p>{text.fix(check.fix)}</p>}
            </li>
          ))}
        </ul>
      )}
      {transport?.mode === "desktop" && <DiagnosticActions transport={transport} />}
    </section>
  );
}
