import { useState } from "react";
import type { ScriptTraceEntry, ScriptTraceSeverity } from "../scripts/scriptSession";
import "./scriptDiagnostics.css";

const severities: Readonly<Record<ScriptTraceSeverity, string>> = {
  0: "Info",
  1: "Verbose",
  2: "Warning",
  3: "Error",
  4: "Fatal",
};

export function ScriptTracePanel({ entries }: { entries: readonly ScriptTraceEntry[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="screen-inspector__diagnostics script-diagnostics__trace"
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Trace ({entries.length})</summary>
      {open && (entries.length === 0 ? <p>No trace entries.</p> : (
        <div className="script-diagnostics__trace-scroll">
          <table aria-label="Script trace entries">
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Script</th>
                <th scope="col">Severity</th>
                <th scope="col">Message</th>
              </tr>
            </thead>
            <tbody>
              {entries.map(({ id, time, script, severity, message }) => {
                const timestamp = new Date(time);
                return (
                  <tr key={id} data-trace-entry={id} data-severity={severity}>
                    <td><time dateTime={timestamp.toISOString()}>{timestamp.toLocaleString()}</time></td>
                    <td>{script}</td>
                    <td>{severity} · {severities[severity]}</td>
                    <td className="script-diagnostics__trace-message">{message}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}
    </details>
  );
}
