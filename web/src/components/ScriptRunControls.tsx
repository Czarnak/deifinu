import { useId } from "react";
import type { ScriptSession } from "../scripts/scriptSession";
import { strings } from "../strings";

const text = strings.inspector.scripts;

export function ScriptRunControls({ session, state }: {
  session: ScriptSession;
  state: ReturnType<ScriptSession["getSnapshot"]>;
}) {
  const promptId = useId();
  const startupError = state.mode === "inspect" && !state.starting && !state.blocked
    ? state.problems.findLast((problem) => problem.severity === "error" && !problem.target) : undefined;
  return <div className="screen-inspector__script-run">
    <div className="screen-inspector__property-choices" role="group" aria-label={text.execution}>
      <button type="button" aria-pressed={state.mode === "inspect"} disabled={state.pausing}
        onClick={() => session.inspect()}>{text.inspect}</button>
      <button type="button" aria-pressed={state.mode === "run"} disabled={state.starting || state.pausing || state.blocked}
        onClick={() => state.trust === "denied" ? session.reviewTrust() : void session.requestRun()}>
        {state.trust === "denied" ? text.reviewPermission : text.run}
      </button>
    </div>
    {state.trust === "prompt" && <dialog open aria-labelledby={promptId}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          session.dismissTrust();
        }
      }}>
      <h3 id={promptId}>{text.permissionPrompt}</h3>
      <div className="screen-inspector__property-choices">
        <button type="button" onClick={() => session.answerTrust(true)}>{text.allow}</button>
        <button type="button" onClick={() => session.answerTrust(false)}>{text.keepInspect}</button>
      </div>
    </dialog>}
    {state.trust === "denied" && <p role="status">{text.permissionDenied}</p>}
    {state.starting && <p role="status">{text.starting}</p>}
    {state.pausing && <p role="status">{text.pausing}</p>}
    {state.blocked && <p role="status">{text.blocked}</p>}
    {startupError && <p role="status">{startupError.message}</p>}
  </div>;
}
