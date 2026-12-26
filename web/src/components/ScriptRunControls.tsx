import { useId, useLayoutEffect, useRef } from "react";
import type { ScriptSession } from "../scripts/scriptSession";
import { strings } from "../strings";

const text = strings.inspector.scripts;

interface ProjectReview {
  differences: readonly { path: string; before?: string; after?: string }[];
  onAllow: () => void;
}

function changedLines(before: string, after: string) {
  const previous = before.split("\n");
  const current = after.split("\n");
  let first = 0;
  while (first < previous.length && first < current.length && previous[first] === current[first]) first++;
  let lastPrevious = previous.length;
  let lastCurrent = current.length;
  while (lastPrevious > first && lastCurrent > first && previous[lastPrevious - 1] === current[lastCurrent - 1]) {
    lastPrevious--;
    lastCurrent--;
  }
  return {
    before: previous.slice(first, lastPrevious).join("\n"),
    after: current.slice(first, lastCurrent).join("\n"),
    firstLine: first + 1,
  };
}

function ScriptTrustPrompt({ session, persistDecision, restoreFocus, projectReview }: {
  session: ScriptSession;
  persistDecision: boolean;
  restoreFocus: () => void;
  projectReview?: ProjectReview | undefined;
}) {
  const promptId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const keepInspect = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const node = dialog.current;
    if (node && !node.open) {
      node.showModal();
      keepInspect.current?.focus();
    }
  }, []);

  function answer(allow: boolean) {
    dialog.current?.close();
    restoreFocus();
    if (allow) projectReview?.onAllow();
    session.answerTrust(allow);
  }

  return <dialog ref={dialog} aria-labelledby={promptId} aria-describedby={promptId + "-lifetime"} onCancel={(event) => {
    event.preventDefault();
    event.currentTarget.close();
    restoreFocus();
    session.dismissTrust();
  }}>
    <h3 id={promptId}>{projectReview ? "Allow scripts for this project?" : text.permissionPrompt}</h3>
    <p id={promptId + "-lifetime"}>{projectReview ? "Approval applies to these scripts and their current event and property bindings." :
      text.permissionLifetime[persistDecision ? "desktop" : "web"]}</p>
    {projectReview && <div className="screen-inspector__script-review">
      {projectReview.differences.map(({ path, before, after }) => {
        const change = changedLines(before ?? "", after ?? "");
        return <details key={path} open>
          <summary>{path}</summary>
          <div className="screen-inspector__script-diff">
            {before !== undefined && <div>
              <strong>Before · line {change.firstLine}</strong><pre>{change.before}</pre>
            </div>}
            {after !== undefined && <div>
              <strong>After · line {change.firstLine}</strong><pre>{change.after}</pre>
            </div>}
          </div>
        </details>;
      })}
    </div>}
    <div className="screen-inspector__property-choices">
      <button type="button" onClick={() => answer(true)}>{text.allow}</button>
      <button ref={keepInspect} type="button" onClick={() => answer(false)}>{text.keepInspect}</button>
    </div>
  </dialog>;
}

export function ScriptRunControls({ session, state, persistDecision = false, projectReview, scopeChange }: {
  session: ScriptSession;
  state: ReturnType<ScriptSession["getSnapshot"]>;
  persistDecision?: boolean;
  projectReview?: ProjectReview | undefined;
  scopeChange?: { label: string; action: () => void; isolated: boolean } | undefined;
}) {
  const runButton = useRef<HTMLButtonElement>(null);
  const executionError = state.mode === "inspect" && !state.starting && !state.blocked
    ? state.problems.findLast((problem) => problem.severity === "error" && (!problem.target ||
      (problem.code === "script-trigger-feedback-limit" && state.stoppedProblemIds.has(problem.id)))) : undefined;
  return <div className="screen-inspector__script-run">
    <div className="screen-inspector__property-choices" role="group" aria-label={text.execution}>
      <button type="button" aria-pressed={state.mode === "inspect"} disabled={state.pausing}
        onClick={() => session.inspect()}>{text.inspect}</button>
      <button ref={runButton} type="button" aria-pressed={state.mode === "run"} disabled={state.starting || state.pausing || state.blocked}
        onClick={() => state.trust === "denied" ? session.reviewTrust() : void session.requestRun()}>
        {state.trust === "denied" ? text.reviewPermission : text.run}
      </button>
      {scopeChange && <button type="button" disabled={state.starting || state.pausing || state.trust === "prompt"}
        onClick={scopeChange.action}>{scopeChange.label}</button>}
    </div>
    {scopeChange?.isolated && state.mode === "run" && <p role="status">Running your isolated handlers.</p>}
    {state.trust === "prompt" && <ScriptTrustPrompt session={session} persistDecision={persistDecision} projectReview={projectReview}
      restoreFocus={() => runButton.current?.focus()} />}
    {state.trust === "denied" && <p role="status">{text.permissionDenied}</p>}
    {state.starting && <p role="status">{text.starting}</p>}
    {state.pausing && <p role="status">{text.pausing}</p>}
    {state.blocked && <p role="status">{text.blocked}</p>}
    {executionError && <p role="status">{executionError.message}</p>}
  </div>;
}
