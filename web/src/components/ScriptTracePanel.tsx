import { useState } from "react";
import type { ScriptTraceEntry, ScriptTraceSeverity } from "../scripts/scriptSession";
import { strings } from "../strings";
import "./scriptDiagnostics.css";

const { problemSeverities, trace: text } = strings.inspector.scripts;
const severities: Readonly<Record<ScriptTraceSeverity, string>> = {
  0: problemSeverities.info,
  1: text.verbose,
  2: problemSeverities.warning,
  3: problemSeverities.error,
  4: text.fatal,
};

export function ScriptTracePanel({ entries }: { entries: readonly ScriptTraceEntry[] }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="screen-inspector__diagnostics script-diagnostics__trace"
      onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{text.summary(entries.length)}</summary>
      {open && (entries.length === 0 ? <p>{text.empty}</p> : (
        <div className="script-diagnostics__trace-scroll">
          <table aria-label={text.entries}>
            <thead>
              <tr>
                <th scope="col">{text.time}</th>
                <th scope="col">{text.script}</th>
                <th scope="col">{text.severity}</th>
                <th scope="col">{text.message}</th>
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
