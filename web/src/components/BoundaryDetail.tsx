import type { WorkspaceFinding } from "../editor/workspaceFindings";
import type { WorkspaceMove } from "../editor/workspaceIntake";
import "./boundaryDetail.css";

const labels = { clipped: "Clipped", outside: "Off-screen", beyond: "Outside workspace" };

export function BoundaryMarker({ finding }: { finding: WorkspaceFinding | undefined }) {
  return finding ? (
    <small className="boundary-marker" data-severity={finding.severity} aria-hidden="true">
      {labels[finding.state]}
    </small>
  ) : null;
}

function display(n: number) {
  return Number(n.toFixed(5));
}

interface Props {
  finding: WorkspaceFinding | undefined;
  disabled: boolean;
  onReveal: () => void;
  onRepair: (operation: WorkspaceMove) => void;
}

export function BoundaryDetail({ finding, disabled, onReveal, onRepair }: Props) {
  const operation = finding?.repair;
  const preview = finding?.preview;
  return (
    <div aria-live="polite">
      {finding && (
        <section className="boundary-detail" data-severity={finding.severity} aria-label="Screen boundary">
          <strong>{finding.severity === "warning" ? "Warning" : "Information"}</strong>
          <p>{finding.message}</p>
          {preview && operation ? (
            <p>After moving, the bounds start at X {display(preview.x)}, Y {display(preview.y)}.
              {" "}Local shift ({operation.dx}, {operation.dy}) px.</p>
          ) : <p>{finding.repairReason}</p>}
          <div className="boundary-detail__actions">
            {finding.state !== "beyond" && !finding.ambiguous &&
              <button type="button" className="btn-secondary" onClick={onReveal}>Show on canvas</button>}
            <button type="button" className="btn-secondary" disabled={disabled || !operation}
              onClick={() => operation && onRepair(operation)}>
              {finding.state === "beyond" ? "Move inside workspace" : "Move inside screen"}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
