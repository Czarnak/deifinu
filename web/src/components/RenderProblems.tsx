import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BundleSourceDiagnostic } from "../bundle";
import { viewIssueText } from "../render/view";
import type { ViewIssue, ViewScene } from "../render/view";
import type { ScriptProblem, ScriptProblemSeverity } from "../scripts/scriptSession";
import { strings } from "../strings";
import "./scriptDiagnostics.css";

const text = strings.inspector.render;
const scriptText = strings.inspector.scripts;
const severities = scriptText.problemSeverities;
type SeverityFilter = "all" | ScriptProblemSeverity;
type ProblemRequest = { id: string };

export type ScriptProblemRow = Omit<ScriptProblem, "time"> & { time?: number };

function issueLabel(issue: ViewIssue): string {
  return [issue.property, viewIssueText(issue)].filter(Boolean).join(" · ");
}

function fallbackCounts(scene: ViewScene) {
  const counts = new Map<string, { count: number; selectionId: string }>();
  const provenance = [
    { id: scene.screen.id, values: scene.screen.provenance },
    ...Array.from(scene.byId.values(), (node) => ({ id: node.id, values: node.item.provenance })),
  ];
  for (const { id, values } of provenance) {
    for (const [property, source] of Object.entries(values)) {
      if (source !== "fallback") continue;
      const current = counts.get(property);
      if (current) current.count++;
      else counts.set(property, { count: 1, selectionId: id });
    }
  }
  return [...counts].sort(([first], [second]) => first.localeCompare(second));
}

function useSiemensSansUnavailable(needed: boolean): boolean {
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (!needed || typeof FontFace === "undefined") return;
    let active = true;
    const face = new FontFace("Siemens Sans", 'local("Siemens Sans")');
    void face.load().catch(() => {
      if (active) setUnavailable(true);
    });
    return () => { active = false; };
  }, [needed]);
  return needed && unavailable;
}

export function RenderProblems({
  scene, imageIssues, sourceIssues, selectItem, scriptProblems = [], problemRequest, navigateScriptProblem,
}: {
  scene: ViewScene;
  imageIssues: readonly ViewIssue[];
  sourceIssues: readonly BundleSourceDiagnostic[];
  selectItem: (id: string) => void;
  scriptProblems?: readonly ScriptProblemRow[];
  problemRequest?: ProblemRequest;
  navigateScriptProblem?: (problem: ScriptProblemRow) => void;
}) {
  const [disclosure, setDisclosure] = useState<{ open: boolean; request: ProblemRequest | undefined }>({
    open: false, request: undefined,
  });
  const [filter, setFilter] = useState<{ severity: SeverityFilter; request: ProblemRequest | undefined }>({
    severity: "all", request: undefined,
  });
  const request = problemRequest && scriptProblems.some(({ id }) => id === problemRequest.id)
    ? problemRequest
    : undefined;
  const open = disclosure.open || (request !== undefined && request !== disclosure.request);
  const severity = filter.request === request ? filter.severity : "all";
  const requestedRow = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    if (!request) return;
    const row = requestedRow.current;
    (row?.querySelector("button") ?? row)?.focus();
  }, [request]);

  const counts = useMemo(() => fallbackCounts(scene), [scene]);
  const usesSiemensSans = useMemo(() => Array.from(scene.byId.values()).some(({ item, visible }) =>
    visible && ["text", "button", "io"].includes(item.kind)
      && item.style.font.family.trim().toLowerCase() === "siemens sans"
  ), [scene]);
  const fontFallback = useSiemensSansUnavailable(usesSiemensSans);
  const nameOf = (id: string) => scene.byId.get(id)?.item.name ?? scene.screen.name;
  const count = scene.issues.length + imageIssues.length + counts.length + sourceIssues.length
    + Number(fontFallback) + scriptProblems.length;
  const renderProblems = open ? [
    ...[...scene.issues, ...imageIssues].map((issue, index) => ({
      key: `issue-${index}`,
      severity: issue.severity ?? (issue.code === "graphic-read" ? "error" : "warning"),
      selectId: issue.selectionId,
      label: <><strong>{nameOf(issue.selectionId)}</strong> · {issueLabel(issue)}</>,
    } as const)),
    ...counts.map(([property, { count, selectionId }]) => ({
      key: `fallback-${property}`,
      severity: "info",
      selectId: selectionId,
      label: text.fallbackCount(property, count),
    } as const)),
    ...sourceIssues.map(({ path, message, severity = "error" }, index) => ({
      key: `source-${index}`,
      severity,
      selectId: undefined,
      label: `${path} · ${message}`,
    } as const)),
    ...(fontFallback ? [{ key: "font", severity: "warning", selectId: undefined, label: text.fontFallback }] as const : []),
  ] : [];
  const visibleRender = renderProblems.filter((row) => severity === "all" || severity === row.severity);
  const visibleScripts = open ? scriptProblems.filter((row) => severity === "all" || severity === row.severity) : [];
  return (
    <details className="screen-inspector__diagnostics screen-inspector__problems" open={open}
      onToggle={(event) => setDisclosure({ open: event.currentTarget.open, request })}>
      <summary>{text.problems(count)}</summary>
      {open && <>
        <label className="script-diagnostics__filter">
          {scriptText.problemSeverity}
          <select value={severity} onChange={(event) =>
            setFilter({ severity: event.currentTarget.value as SeverityFilter, request })}>
            <option value="all">{scriptText.allSeverities}</option>
            {Object.entries(severities).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {visibleRender.length > 0 && <ul>
          {visibleRender.map(({ key, severity, selectId, label }) => (
            <li key={key} data-severity={severity}>
              <span className="script-diagnostics__severity">{severities[severity]}</span>
              {selectId === undefined ? label : <button type="button" onClick={() => selectItem(selectId)}>{label}</button>}
            </li>
          ))}
        </ul>}
        {visibleScripts.length > 0 && <section className="script-diagnostics__section" aria-label={scriptText.problems}>
          <h3>{scriptText.problems}</h3>
          <ul>
            {visibleScripts.map((problem) => {
              const { id, message, script, severity, target } = problem;
              const time = problem.time === undefined ? undefined : new Date(problem.time);
              const navigate = target ? navigateScriptProblem : undefined;
              const binding = target && [...target.itemPath, target.event ?? target.property].filter(Boolean).join(" / ");
              const label = <>{script && <><strong>{script}</strong> · </>}{message}</>;
              return (
                <li key={id} data-script-problem={id} data-severity={severity} tabIndex={navigate ? undefined : -1}
                  ref={id === request?.id ? requestedRow : undefined}>
                  <span className="script-diagnostics__severity">{severities[severity]}</span>
                  {navigate ? <button type="button" onClick={() => navigate(problem)}>{label}</button> : label}
                  {(binding || time) && <small className="script-diagnostics__problem-detail" title={target?.sourcePath}>
                    {binding}
                    {binding && time && " · "}
                    {time && <><time dateTime={time.toISOString()}>{time.toLocaleString()}</time>
                      {" · "}{scriptText.occurrences(problem.count)}
                    </>}
                  </small>}
                </li>
              );
            })}
          </ul>
        </section>}
        {visibleRender.length + visibleScripts.length === 0 &&
          <p>{count === 0 ? text.noProblems : scriptText.noMatchingProblems}</p>}
      </>}
    </details>
  );
}
