import type { DoctorState } from "../store";
import { strings } from "../strings";

const text = strings.systemCheck;

function statusMessage(state: DoctorState): string {
  if (state.status === "error") return ""; // the alert covers it
  if (state.status !== "ready") return text.running;
  const count = (status: "fail" | "warn") =>
    state.checks.filter((check) => check.status === status).length;
  return text.finished(count("fail"), count("warn"));
}

/** The desktop app's `host.doctor` results: what this computer is ready for and how to fix the rest. */
export function SystemCheck({ state }: { state: DoctorState }) {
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
    </section>
  );
}
