import type { BundleState } from "../store";
import { strings } from "../strings";
import { BundleSummary } from "./BundleSummary";
import { ScreenInspector } from "./ScreenInspector";

const text = strings.open;

function statusMessage(state: BundleState): string {
  if (state.status === "loading") return text.loading;
  if (state.status === "ready") return text.opened(state.bundle.manifest.name);
  return "";
}

/** What came out of the last selection: progress, the errors, or the opened bundle. */
export function BundleView({ state }: { state: BundleState }) {
  return (
    <>
      {/* Always in the page, so screen readers announce changes to it. */}
      <p role="status" className="muted">
        {statusMessage(state)}
      </p>
      {state.status === "error" && (
        <div role="alert" className="alert">
          <h2>{text.errorsHeading}</h2>
          <ul>
            {state.errors.map((error) => (
              <li key={error}>{error}</li>
            ))}
          </ul>
        </div>
      )}
      {state.status === "ready" && <BundleSummary bundle={state.bundle} />}
      {state.status === "ready" && state.bundle.screens.length > 0 && (
        <ScreenInspector screens={state.bundle.screens} />
      )}
    </>
  );
}
