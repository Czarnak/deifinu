import { useId, useLayoutEffect, useRef } from "react";
import type { ScriptSession } from "../scripts/scriptSession";
import { strings } from "../strings";

const text = strings.inspector.scripts;

function ScriptTrustPrompt({ session, persistDecision, restoreFocus }: {
  session: ScriptSession;
  persistDecision: boolean;
  restoreFocus: () => void;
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
    session.answerTrust(allow);
  }

  return <dialog ref={dialog} aria-labelledby={promptId} aria-describedby={promptId + "-lifetime"} onCancel={(event) => {
    event.preventDefault();
    event.currentTarget.close();
    restoreFocus();
    session.dismissTrust();
  }}>
    <h3 id={promptId}>{text.permissionPrompt}</h3>
    <p id={promptId + "-lifetime"}>{text.permissionLifetime[persistDecision ? "desktop" : "web"]}</p>
    <div className="screen-inspector__property-choices">
      <button type="button" onClick={() => answer(true)}>{text.allow}</button>
      <button ref={keepInspect} type="button" onClick={() => answer(false)}>{text.keepInspect}</button>
    </div>
  </dialog>;
}

export function ScriptRunControls({ session, state, persistDecision = false }: {
  session: ScriptSession;
  state: ReturnType<ScriptSession["getSnapshot"]>;
  persistDecision?: boolean;
}) {
  const runButton = useRef<HTMLButtonElement>(null);
  const startupError = state.mode === "inspect" && !state.starting && !state.blocked
    ? state.problems.findLast((problem) => problem.severity === "error" && !problem.target) : undefined;
  return <div className="screen-inspector__script-run">
    <div className="screen-inspector__property-choices" role="group" aria-label={text.execution}>
      <button type="button" aria-pressed={state.mode === "inspect"} disabled={state.pausing}
        onClick={() => session.inspect()}>{text.inspect}</button>
      <button ref={runButton} type="button" aria-pressed={state.mode === "run"} disabled={state.starting || state.pausing || state.blocked}
        onClick={() => state.trust === "denied" ? session.reviewTrust() : void session.requestRun()}>
        {state.trust === "denied" ? text.reviewPermission : text.run}
      </button>
    </div>
    {state.trust === "prompt" && <ScriptTrustPrompt session={session} persistDecision={persistDecision}
      restoreFocus={() => runButton.current?.focus()} />}
    {state.trust === "denied" && <p role="status">{text.permissionDenied}</p>}
    {state.starting && <p role="status">{text.starting}</p>}
    {state.pausing && <p role="status">{text.pausing}</p>}
    {state.blocked && <p role="status">{text.blocked}</p>}
    {startupError && <p role="status">{startupError.message}</p>}
  </div>;
}
