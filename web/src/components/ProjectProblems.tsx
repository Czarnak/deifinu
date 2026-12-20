import { useEffect, useState } from "react";
import type { OpenedBundle } from "../bundle/types";
import { readProjectProblems, type ProjectProblem } from "../editor/projectProblems";
import "./projectProblems.css";

type CheckResult = { bundle: OpenedBundle; problems: ProjectProblem[] } | { bundle: OpenedBundle; failed: true };

export function ProjectProblems({ bundle }: { bundle: OpenedBundle }) {
  const [result, setResult] = useState<CheckResult>();
  const current = result?.bundle === bundle ? result : undefined;
  const problems = current && "problems" in current ? current.problems : undefined;

  useEffect(() => {
    const controller = new AbortController();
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
  const warnings = (problems?.length ?? 0) - errors;
  const counts = [
    errors > 0 ? `${errors} ${errors === 1 ? "error" : "errors"}` : undefined,
    warnings > 0 ? `${warnings} ${warnings === 1 ? "warning" : "warnings"}` : undefined,
  ].filter(Boolean).join(" and ");

  return (
    <section className="project-problems" aria-label="Problems">
      <p role="status" className="muted">
        {!current ? "Checking captured sources…" : "failed" in current
          ? "Could not check the captured sources." : counts || "No problems found in captured sources."}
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
