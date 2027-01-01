import { useEffect, useMemo, useState } from "react";
import type { OpenedBundle } from "../bundle/types";
import { readProjectProblems, type ProjectProblem } from "../editor/projectProblems";
import { screenFindings, type WorkspaceFinding } from "../editor/workspaceFindings";
import type { Box } from "../editor/workspaceGeometry";
import type { WorkspaceAdjustment } from "../editor/workspaceIntake";
import type { EditorItemTarget } from "./projectCanvasGeometry";
import "./projectProblems.css";

type CheckResult = { bundle: OpenedBundle; problems: ProjectProblem[] } | { bundle: OpenedBundle; failed: true };

interface ProjectProblemsProps {
  bundle: OpenedBundle;
  adjustments?: readonly WorkspaceAdjustment[] | undefined;
  onShowBoundary?: ((viewPath: string, item: EditorItemTarget) => void) | undefined;
}

interface BoundaryGroup {
  screen: string;
  sourcePath: string;
  viewPath: string | undefined;
  rows: readonly WorkspaceFinding[];
}

async function checkBoundaries(bundle: OpenedBundle, signal: AbortSignal) {
  const groups: BoundaryGroup[] = [];
  let warnings = 0;
  let info = 0;
  let start = performance.now();
  for (const [index, screen] of bundle.screens.entries()) {
    // Let a newer preview interrupt large project scans between screen revisions.
    if (performance.now() - start > 10) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      start = performance.now();
    }
    signal.throwIfAborted();
    const rows = screenFindings(screen);
    if (!rows.length) continue;
    groups.push({
      screen: screen.name, sourcePath: screen.sourcePath, viewPath: bundle.manifest.contents.screens[index], rows,
    });
    for (const row of rows) {
      if (row.severity === "warning") warnings++;
      else info++;
    }
  }
  return { groups, warnings, info };
}

type BoundaryResult = { bundle: OpenedBundle; report?: Awaited<ReturnType<typeof checkBoundaries>> };

function boxLabel(box: Box) {
  return `(${box.x}, ${box.y}), ${box.width} × ${box.height} px`;
}

function groupAdjustments(adjustments: readonly WorkspaceAdjustment[]) {
  const groups = new Map<string, WorkspaceAdjustment[]>();
  for (const adjustment of adjustments) {
    const key = JSON.stringify([adjustment.sourcePath, adjustment.screen]);
    const rows = groups.get(key);
    if (rows) rows.push(adjustment);
    else groups.set(key, [adjustment]);
  }
  return groups;
}

function BoundaryList({ group, onShowBoundary }: {
  group: BoundaryGroup;
  onShowBoundary: ProjectProblemsProps["onShowBoundary"];
}) {
  const { screen, sourcePath, viewPath, rows } = group;
  return (
    <details>
      <summary>{screen} ({rows.length}) <small className="muted">{sourcePath}</small></summary>
      <ul className="project-problems__list">
        {rows.map(({ nodeId, item, layer, ancestors, severity, message, ambiguous }) => (
          <li key={nodeId}>
            <strong className={`project-problems__${severity}`}>{severity === "warning" ? "Warning" : "Info"}</strong>
            {" · "}{[layer, ...ancestors, item].join(" / ")}
            <p>{message}</p>
            {ambiguous || !viewPath
              ? <p>{ambiguous ? "Ambiguous item name on this layer." : "Screen view unavailable."}</p>
              : <button type="button" className="btn-secondary" disabled={!onShowBoundary}
                  onClick={() => onShowBoundary?.(viewPath, { item, layer })}>Show on canvas</button>}
          </li>
        ))}
      </ul>
    </details>
  );
}

function AdjustmentList({ rows }: { rows: WorkspaceAdjustment[] }) {
  const { screen, sourcePath } = rows[0]!;
  return (
    <details>
      <summary>Import adjustments · {screen} ({rows.length}) <small className="muted">{sourcePath}</small></summary>
      <ul className="project-problems__list">
        {rows.map(({ layer, item, before, after, sides, becameVisible, overlaps }, index) => (
          <li key={index}>
            <strong className="project-problems__warning">Warning</strong> · {layer} / {item}
            <p>Moved inside the workspace on import ({sides.join(", ")}).</p>
            <p>Original {boxLabel(before)}. After import {boxLabel(after)}.</p>
            {becameVisible && <p>The object became visible on the screen.</p>}
            {overlaps.length > 0 && <p>Possible new bounding-box overlap with {overlaps.join(", ")}.</p>}
          </li>
        ))}
      </ul>
    </details>
  );
}

const noAdjustments: readonly WorkspaceAdjustment[] = [];

export function ProjectProblems({ bundle, adjustments = noAdjustments, onShowBoundary }: ProjectProblemsProps) {
  const [result, setResult] = useState<CheckResult>();
  const [boundaries, setBoundaries] = useState<BoundaryResult>();
  const current = result?.bundle === bundle ? result : undefined;
  const problems = current && "problems" in current ? current.problems : undefined;
  const checked = boundaries?.bundle === bundle ? boundaries : undefined;
  const report = checked?.report;
  const imports = useMemo(() => groupAdjustments(adjustments), [adjustments]);

  useEffect(() => {
    const controller = new AbortController();
    void checkBoundaries(bundle, controller.signal).then(
      (report) => {
        if (!controller.signal.aborted) setBoundaries({ bundle, report });
      },
      () => {
        if (!controller.signal.aborted) setBoundaries({ bundle });
      },
    );
    void readProjectProblems(bundle, controller.signal).then(
      (problems) => {
        if (!controller.signal.aborted) setResult({ bundle, problems });
      },
      () => {
        if (!controller.signal.aborted) setResult({ bundle, failed: true });
      },
    );
    return () => controller.abort();
  }, [bundle]);

  const errors = problems?.filter(({ severity }) => severity === "error").length ?? 0;
  const warnings = problems?.filter(({ severity }) => severity === "warning").length ?? 0;
  const counts = [
    errors > 0 ? `${errors} ${errors === 1 ? "error" : "errors"}` : undefined,
    warnings > 0 ? `${warnings} ${warnings === 1 ? "warning" : "warnings"}` : undefined,
  ].filter(Boolean).join(" and ");
  const boundaryWarnings = (report?.warnings ?? 0) + adjustments.length;
  const boundaryCounts = [
    boundaryWarnings > 0 ? `${boundaryWarnings} ${boundaryWarnings === 1 ? "warning" : "warnings"}` : undefined,
    report?.info ? `${report.info} info` : undefined,
  ].filter(Boolean).join(" and ");

  return (
    <section className="project-problems" aria-label="Problems">
      <p role="status" className={report && boundaryCounts ? "visually-hidden" : "muted"}>
        {!checked ? "Checking screen boundaries…" : !report ? "Could not check screen boundaries."
          : boundaryCounts ? `Screen boundaries · ${boundaryCounts}` : "No screen boundary issues."}
      </p>
      {boundaryCounts && (
        <details className="project-problems__boundaries">
          <summary>Screen boundaries · {boundaryCounts}</summary>
          {report?.groups.map((group) => (
            <BoundaryList key={group.viewPath ?? group.sourcePath} group={group} onShowBoundary={onShowBoundary} />
          ))}
          {Array.from(imports, ([key, rows]) => <AdjustmentList key={key} rows={rows} />)}
        </details>
      )}
      <p role="status" className="muted">
        {!current ? "Checking captured sources…" : "failed" in current
          ? "Could not check the captured sources." : counts ? `Captured sources · ${counts}` : "No problems found in captured sources."}
      </p>
      {problems && problems.length > 0 && (
        <ul className="project-problems__list">
          {problems.map(({ severity, code, path, screen, item, property, message, suggestion }, index) => {
            const location = [screen, item, property].filter(Boolean).join(" / ");
            return (
              <li key={`${path}-${code}-${index}`}>
                <strong className={`project-problems__${severity}`}>{severity === "error" ? "Error" : "Warning"}</strong>
                <p>{message}</p>
                <small className="muted">{location ? `${path} · ${location}` : path}</small>
                {suggestion && <p>{suggestion}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
