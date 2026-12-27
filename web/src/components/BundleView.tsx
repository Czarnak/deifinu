import { useMemo } from "react";
import type {
  BundleInventory,
  BundleResourceCoverage,
  OpenedBundle,
} from "../bundle/types";
import type { ExampleRoute } from "../examples/loadExample";
import { createLiveResolver } from "../render/bindings";
import { TagStore } from "../render/bindings/tagStore";
import { normalizeBundle } from "../render/normalize";
import { createScenarioReplay } from "../render/view/scenarioReplay";
import { prepareBundleTagAliases } from "../render/view/scene";
import type { BundleState } from "../store";
import { strings } from "../strings";
import { BundleSummary } from "./BundleSummary";
import { ScreenInspector } from "./ScreenInspector";
import { ScriptInventoryPanel } from "./ScriptInventoryPanel";

const text = strings.open;

/** Graphics diagnostics about the compile itself, which concern every screen of the bundle. */
const COMPILE_STATE_CODES = new Set(["stale-compiled", "unsaved-compile"]);

export function graphicsSourceIssues(
  diagnostics: readonly { code: string; message: string }[],
): { path: string; message: string }[] {
  return diagnostics
    .filter(({ code }) => COMPILE_STATE_CODES.has(code))
    .map(({ message }) => ({ path: "graphics/index.json", message }));
}

function BundleInspector({ bundle, desktopProduced, persistScriptDecisions, projectScriptKey, example, onExampleScreenChange }: {
  bundle: OpenedBundle;
  desktopProduced: boolean;
  persistScriptDecisions: boolean;
  projectScriptKey: string | undefined;
  example: Extract<BundleState, { status: "ready" }>["example"];
  onExampleScreenChange: ((route: ExampleRoute) => void) | undefined;
}) {
  const model = useMemo(() => normalizeBundle(bundle), [bundle]);
  const live = useMemo(() => {
    const resolver = createLiveResolver(
      new TagStore(bundle.tagTables, bundle.manifest.languages[0]),
      bundle.lists,
    );
    prepareBundleTagAliases(model, resolver);
    return resolver;
  }, [bundle, model]);
  const scenarioReplay = useMemo(() => createScenarioReplay(model, bundle, live.store), [bundle, model, live]);
  const sourceIssues = [
    ...bundle.sourceDiagnostics,
    ...(bundle.graphicsDiagnostics ?? []),
    ...(bundle.listDiagnostics ?? []),
    ...graphicsSourceIssues(bundle.graphics?.diagnostics ?? []),
  ];
  return (
    <ScreenInspector
      screens={bundle.screens}
      faceplates={bundle.faceplates}
      scriptCatalog={bundle.scriptCatalog}
      desktopProduced={desktopProduced}
      persistScriptDecisions={persistScriptDecisions}
      projectScriptKey={projectScriptKey}
      model={model}
      entries={bundle.entries}
      sourceIssues={sourceIssues}
      live={live}
      tagTables={bundle.tagTables}
      scenarios={bundle.scenarios}
      scenarioReplay={scenarioReplay}
      schemaVersion={bundle.manifest.schemaVersion}
      catalogueSource={bundle.manifest.source}
      example={example}
      onExampleScreenChange={example && onExampleScreenChange
        ? (screen) => onExampleScreenChange({ example: example.alias, screen })
        : undefined}
    />
  );
}

const resourceScopes: Record<BundleResourceCoverage["scope"], string> = {
  wholeDevice: "Whole-device capture",
  partial: "Partial device capture",
  unknown: "Device scope unknown",
};

function humanize(value: string): string {
  const words = value.replace(/([a-z])([A-Z])/g, "$1 $2");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function Resources({ coverage }: { coverage: BundleResourceCoverage }) {
  return (
    <section aria-labelledby="resources-heading">
      <h2 id="resources-heading">Resource coverage</h2>
      <p>
        {resourceScopes[coverage.scope]} · {coverage.referenceIssues}{" "}
        {coverage.referenceIssues === 1
          ? "reference issue"
          : "reference issues"}
      </p>
      {coverage.languages.length > 0 && (
        <p>Resource languages · {coverage.languages.join(", ")}</p>
      )}
      <dl>
        {coverage.categories.map(({ kind, status, count, detail }) => (
          <div key={kind}>
            <dt>{humanize(kind)}</dt>
            <dd>
              {humanize(status)}
              {count === null ? "" : ` · ${String(count)}`}
              {detail && <p className="muted">{detail}</p>}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function BundleReport({ inventory }: { inventory: BundleInventory }) {
  const { resources, faceplates } = inventory;
  return (
    <div className="bundle-report">
      {faceplates !== null && (
        <section aria-labelledby="faceplate-coverage-heading">
          <h2 id="faceplate-coverage-heading">Faceplate coverage</h2>
          <dl>
            <div>
              <dt>Resolved instances</dt>
              <dd>{faceplates.resolved}</dd>
            </div>
            <div>
              <dt>Missing instances</dt>
              <dd>{faceplates.missing}</dd>
            </div>
            <div>
              <dt>Conflicts</dt>
              <dd>{faceplates.conflicts}</dd>
            </div>
            <div>
              <dt>Embedded definitions</dt>
              <dd>{faceplates.types}</dd>
            </div>
            <div>
              <dt>Missing graphics</dt>
              <dd>{faceplates.missingGraphics}</dd>
            </div>
          </dl>
        </section>
      )}
      {resources !== null && <Resources coverage={resources} />}
    </div>
  );
}

function statusMessage(state: BundleState): string {
  if (state.status === "loading") return text.loading;
  if (state.status === "ready") return text.opened(state.bundle.manifest.name);
  return "";
}

/** What came out of the last selection: progress, the errors, or the opened bundle. */
export function BundleView({
  state,
  desktopProduced = false,
  persistScriptDecisions = false,
  projectScriptKey,
  showSummary = true,
  showReport = true,
  onExampleScreenChange,
}: {
  state: BundleState;
  desktopProduced?: boolean;
  persistScriptDecisions?: boolean;
  projectScriptKey?: string;
  showSummary?: boolean;
  showReport?: boolean;
  onExampleScreenChange?: (route: ExampleRoute) => void;
}) {
  return (
    <>
      {/* Always in the page, so screen readers announce changes to it. */}
      <p role="status" className="muted bundle-status">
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
      {state.status === "ready" && (
        <>
          {showSummary && <BundleSummary bundle={state.bundle} />}
          {state.bundle.screens.length > 0 ? (
            <BundleInspector key={state.openId} bundle={state.bundle} desktopProduced={desktopProduced}
              persistScriptDecisions={persistScriptDecisions} projectScriptKey={projectScriptKey} example={state.example}
              onExampleScreenChange={onExampleScreenChange} />
          ) : (state.bundle.scriptCatalog.modules.size > 0 || state.bundle.scriptCatalog.diagnostics.length > 0) && (
            <ScriptInventoryPanel key={state.openId} inventory={state.bundle.scriptCatalog.apiInventory}
              diagnostics={state.bundle.scriptCatalog.diagnostics} />
          )}
          {showReport && state.bundle.inventory !== null && (
            <BundleReport inventory={state.bundle.inventory} />
          )}
        </>
      )}
    </>
  );
}
