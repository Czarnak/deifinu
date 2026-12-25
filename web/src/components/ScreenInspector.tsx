import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  BundleEntry,
  BundleFaceplate,
  BundleScenario,
  BundleSourceDiagnostic,
  BundleTagTable,
} from "../bundle";
import type { CatalogueSourceProfile } from "../editor/catalogue";
import { authorizeProjectScripts } from "../editor/projectScripts";
import type { Bundle, ScreenView } from "../generated/types";
import type { LiveResolver } from "../render/bindings";
import type {
  RenderModel,
  RenderScreen,
  ResolveRenderProperties,
} from "../render/normalize";
import { buildViewScene } from "../render/view";
import type { ViewPreviewMode } from "../render/view";
import type { ScenarioReplay } from "../render/view/scenarioReplay";
import type { ScriptApiTarget } from "../scripts/scriptApiInventory";
import type { ScriptCatalog } from "../scripts/scriptCatalog";
import { projectScriptTrustHash, projectScriptTrustStore, readProjectScriptReview, saveProjectScriptReview } from "../scripts/projectScriptReview";
import { ScriptSession } from "../scripts/scriptSession";
import {
  desktopScriptTrustStore,
  pageScriptTrustStore,
} from "../scripts/scriptTrust";
import { strings } from "../strings";
import type { ScriptProblemRow } from "./RenderProblems";
import { sceneSession, type OpenPopup } from "./sceneSession";
import { ScreenDocument } from "./ScreenDocument";
import type {
  ExampleScreenSelection,
  LocalScreenNavigation,
  ScriptFocus,
} from "./screenNavigation";
import { ScriptInventoryPanel } from "./ScriptInventoryPanel";
import { ScriptRunControls } from "./ScriptRunControls";
import { rootScriptInstance } from "./scriptScene";
import { routeScriptUi } from "./scriptUiRouter";
import "./screenInspector.css";

const noFaceplates: ReadonlyMap<string, BundleFaceplate> = new Map();
const noEntries: ReadonlyMap<string, BundleEntry> = new Map();
const noTagTables: readonly BundleTagTable[] = [];
const noScenarios: readonly BundleScenario[] = [];

function hasBasicControls(items: RenderScreen["items"]): boolean {
  return items.some((item) => item.kind === "control" || hasBasicControls(item.children));
}
const noSourceIssues: readonly BundleSourceDiagnostic[] = [];
const text = strings.inspector;
const absentScriptState = () => undefined;
const absentScriptSubscription = () => () => undefined;
const noStoppedScriptProblems: ReadonlySet<string> = new Set();

function saveModel(screen: RenderScreen) {
  const json = JSON.stringify(
    screen,
    (_key: string, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value,
    2,
  );
  const url = URL.createObjectURL(
    new Blob([json], { type: "application/json" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = `${screen.name.replace(/[^\p{L}\p{N}_.-]+/gu, "-")}-render-model.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function ScreenInspector({
  screens,
  faceplates = noFaceplates,
  model,
  entries = noEntries,
  sourceIssues = noSourceIssues,
  scriptCatalog,
  desktopProduced = false,
  persistScriptDecisions = false,
  projectScriptKey,
  resolveProperties,
  live,
  tagTables = noTagTables,
  scenarios = noScenarios,
  scenarioReplay,
  schemaVersion = "0.1",
  catalogueSource = null,
  example,
  onExampleScreenChange,
}: {
  screens: readonly ScreenView[];
  faceplates?: ReadonlyMap<string, BundleFaceplate>;
  model?: RenderModel;
  entries?: ReadonlyMap<string, BundleEntry>;
  sourceIssues?: readonly BundleSourceDiagnostic[];
  scriptCatalog?: ScriptCatalog;
  desktopProduced?: boolean;
  persistScriptDecisions?: boolean;
  projectScriptKey?: string | undefined;
  resolveProperties?: ResolveRenderProperties;
  live?: LiveResolver;
  tagTables?: readonly BundleTagTable[];
  scenarios?: readonly BundleScenario[];
  scenarioReplay?: ScenarioReplay | undefined;
  schemaVersion?: Bundle["schemaVersion"];
  catalogueSource?: CatalogueSourceProfile | null;
  example?: ExampleScreenSelection | undefined;
  onExampleScreenChange?: ((screen: string) => void) | undefined;
}) {
  const headingId = useId();
  const [localNavigation, setLocalNavigation] =
    useState<LocalScreenNavigation>();
  // A new history selection supersedes navigation made under the previous selection.
  const navigation =
    localNavigation?.example === example ? localNavigation : undefined;
  const activePath =
    navigation?.path ?? example?.screenPath ?? screens[0]?.sourcePath;
  const [previewMode, setPreviewMode] = useState<ViewPreviewMode>("editor");
  const [paused, setPaused] = useState(false);
  const [controlsRunning, setControlsRunning] = useState(false);
  const active =
    screens.find((screen) => screen.sourcePath === activePath) ?? screens[0];
  const screenRootIds = useMemo(
    () =>
      new Map([
        ...screens.map(
          ({ sourcePath, root }) => [sourcePath, root.id] as const,
        ),
        ...[...(scriptCatalog?.faceplates ?? [])].map(
          ([path, { rootItemId }]) => [path, rootItemId] as const,
        ),
      ]),
    [screens, scriptCatalog],
  );
  const navigationScene =
    navigation?.path === active?.sourcePath ? navigation?.session : undefined;
  const rootSession = useMemo(
    () =>
      navigationScene ??
      sceneSession(
        model?.screens.find(
          ({ sourcePath }) => sourcePath === active?.sourcePath,
        ),
        model,
        entries,
        screenRootIds,
        resolveProperties,
        live,
      ),
    [
      navigationScene,
      active?.sourcePath,
      model,
      entries,
      screenRootIds,
      resolveProperties,
      live,
    ],
  );
  const [popups, setPopups] = useState<readonly OpenPopup[]>([]);
  const currentPopups = useRef<readonly OpenPopup[]>([]);
  const nextPopup = useRef(0);
  const [scriptFocus, setScriptFocus] = useState<ScriptFocus>();
  const [loginRequest, setLoginRequest] = useState<object>();
  const onDismissLogin = useCallback((request: object) => {
    setLoginRequest((pending) => (pending === request ? undefined : pending));
  }, []);
  const onClosePopup = useCallback((key: string) => {
    const closed = currentPopups.current.find((popup) => popup.key === key);
    if (!closed) return;
    closed.session.detach();
    currentPopups.current = currentPopups.current.filter(
      (popup) => popup.key !== key,
    );
    setPopups(currentPopups.current);
  }, []);
  const projectScripts = useMemo(() => scriptCatalog && projectScriptKey !== undefined
    ? authorizeProjectScripts(scriptCatalog, projectScriptKey) : undefined, [scriptCatalog, projectScriptKey]);
  const [scope, setScope] = useState<{ catalog: ScriptCatalog; kind: "isolated" | "full" }>();
  const selectedScope = scope?.catalog === scriptCatalog ? scope?.kind : undefined;
  const hasIsolated = Boolean(projectScripts?.catalog.modules.size);
  const useIsolated = hasIsolated && selectedScope !== "full";
  const scriptSession = useMemo(() => {
    if (!live || !scriptCatalog?.modules.size) return undefined;
    return new ScriptSession({
      catalog: useIsolated && projectScripts ? projectScripts.catalog : scriptCatalog,
      store: live.store,
      tables: tagTables,
      ...(projectScriptKey !== undefined ? {
        approvedIsolatedHandlers: useIsolated,
        trustStore: projectScriptTrustStore(projectScriptKey),
        hash: () => projectScriptTrustHash(scriptCatalog),
      } : {
        desktopProduced,
        trustStore: persistScriptDecisions ? desktopScriptTrustStore : pageScriptTrustStore,
      }),
    });
  }, [live, scriptCatalog, tagTables, desktopProduced, persistScriptDecisions, projectScripts, projectScriptKey, useIsolated]);
  useEffect(() => {
    scriptSession?.connect();
    if (selectedScope) void scriptSession?.requestRun();
    return () => scriptSession?.disconnect();
  }, [scriptSession, selectedScope]);
  const scriptState = useSyncExternalStore<
    ReturnType<ScriptSession["getSnapshot"]> | undefined
  >(
    scriptSession?.subscribe ?? absentScriptSubscription,
    scriptSession?.getSnapshot ?? absentScriptState,
    scriptSession?.getSnapshot ?? absentScriptState,
  );
  const controlsOnly = useMemo(() => !scriptSession && model !== undefined &&
    [...model.screens, ...model.faceplates.values()].some(({ items }) => hasBasicControls(items)), [scriptSession, model]);
  const scriptRunning = scriptState?.mode === "run" || (controlsOnly && controlsRunning);
  const staticProblems = useMemo((): ScriptProblemRow[] => {
    if (!scriptCatalog) return [];
    const sourceProblems: ScriptProblemRow[] = scriptCatalog.diagnostics.map(
      ({ code, path, message }, index) => ({
        id: `script-source-${index}`,
        code,
        severity: code === "orphan-script-module" ? "info" : "error",
        message: `${path} · ${message}`,
        count: 1,
        stopped: false,
      }),
    );
    const gaps = scriptCatalog.apiInventory.scripts.flatMap((script, index) => {
      if (!script.willStop) return [];
      const members = script.uses.filter(
        ({ classification }) =>
          classification === "gap" || classification === "unknown",
      );
      return script.targets.map((target, targetIndex): ScriptProblemRow => ({
        id: `script-static-${index}-${targetIndex}`,
        code: "script-will-stop",
        severity: "warning",
        count: 1,
        stopped: false,
        message: text.scripts.unsupportedApis(members.map(({ api }) => api)),
        target,
        ...(script.functionName !== null && { script: script.functionName }),
      }));
    });
    return [...sourceProblems, ...gaps];
  }, [scriptCatalog]);
  const scriptProblems = useMemo(
    () => [...staticProblems, ...(scriptState?.problems ?? [])],
    [staticProblems, scriptState?.problems],
  );

  useLayoutEffect(() => {
    scriptSession?.setUiEffectHandler((origin, effects) =>
      routeScriptUi(
        {
          activePath,
          currentPopups,
          entries,
          example,
          live,
          model,
          nextPopup,
          onClosePopup,
          resolveProperties,
          rootSession,
          screenRootIds,
          screens,
          setLocalNavigation,
          setLoginRequest,
          setPopups,
          setScriptFocus,
        },
        origin,
        effects,
      ),
    );
  });

  if (!active) return null;
  const renderScreen = model?.screens.find(
    ({ sourcePath }) => sourcePath === active.sourcePath,
  );
  const names = new Set<string>();
  const ambiguousNames = new Set<string>();
  for (const { name } of screens) {
    if (names.has(name)) ambiguousNames.add(name);
    else names.add(name);
  }
  function navigateToItem(screenPath: string, id: string) {
    setScriptFocus(undefined);
    const session =
      screenPath === navigation?.path ? navigation.session : undefined;
    setLocalNavigation({ example, path: screenPath, item: { id }, session });
  }
  function navigateToScript(target: ScriptApiTarget) {
    if (target.kind === "screen") {
      navigateToItem(target.sourcePath, target.itemId);
      return;
    }
    if (!model) return;
    const renderScreens = renderScreen
      ? [
          renderScreen,
          ...model.screens.filter((entry) => entry !== renderScreen),
        ]
      : model.screens;
    for (const screen of renderScreens) {
      const scene = buildViewScene(screen, model, entries, resolveProperties, {
        mode: previewMode,
        visibility: new Map(),
      });
      const match = [...scene.byId.values()].find(
        (node) =>
          (node.item.sourcePath === target.sourcePath &&
            node.item.id === target.itemId) ||
          (target.itemId === target.sourcePath &&
            node.embed?.screen.sourcePath === target.sourcePath),
      );
      if (match) {
        navigateToItem(screen.sourcePath, match.id);
        return;
      }
    }
  }

  return (
    <section className="screen-inspector" aria-labelledby={headingId}>
      <div className="screen-inspector__heading">
        <h2 id={headingId}>{text.heading}</h2>
        {screens.length === 1 ? (
          <p>{active.name}</p>
        ) : (
          <label>
            {text.screen}
            <select
              aria-label={text.screen}
              value={active.sourcePath}
              onChange={(event) => {
                const path = event.currentTarget.value;
                setScriptFocus(undefined);
                setLocalNavigation({ example, path });
                const name = screens.find(
                  ({ sourcePath }) => sourcePath === path,
                )?.name;
                if (example && name?.trim() && !ambiguousNames.has(name))
                  onExampleScreenChange?.(name);
              }}
            >
              {screens.map((screen) => (
                <option value={screen.sourcePath} key={screen.sourcePath}>
                  {ambiguousNames.has(screen.name)
                    ? screen.sourcePath
                    : screen.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {renderScreen && (
          <button type="button" onClick={() => saveModel(renderScreen)}>
            {text.render.saveModel}
          </button>
        )}
      </div>
      {scriptSession && scriptState && (
        <ScriptRunControls
          session={scriptSession}
          state={scriptState}
          persistDecision={persistScriptDecisions}
          projectReview={projectScriptKey !== undefined && scriptCatalog && !useIsolated && scriptState.trust === "prompt" ? {
            differences: readProjectScriptReview(projectScriptKey, scriptCatalog),
            onAllow: () => saveProjectScriptReview(projectScriptKey, scriptCatalog),
          } : undefined}
          scopeChange={hasIsolated && projectScripts?.hasUnapproved && scriptCatalog ? {
            label: useIsolated ? "Run all project scripts" : "Run my isolated scripts",
            action: () => setScope({ catalog: scriptCatalog, kind: useIsolated ? "full" : "isolated" }),
            isolated: useIsolated,
          } : undefined}
        />
      )}
      {controlsOnly && <div className="screen-inspector__property-choices" role="group" aria-label={text.scripts.execution}>
        <button type="button" aria-pressed={!controlsRunning} onClick={() => setControlsRunning(false)}>{text.scripts.inspect}</button>
        <button type="button" aria-pressed={controlsRunning} onClick={() => setControlsRunning(true)}>{text.scripts.run}</button>
      </div>}
      <ScreenDocument
        screen={active}
        session={rootSession}
        faceplates={faceplates}
        model={model}
        entries={entries}
        sourceIssues={sourceIssues}
        scriptCatalog={scriptCatalog}
        scriptSession={scriptSession}
        scriptRunning={scriptRunning}
        scriptPausing={scriptState?.pausing === true}
        popups={popups}
        onClosePopup={onClosePopup}
        scriptFocus={
          scriptFocus?.surfaceKey === rootScriptInstance &&
          scriptFocus.example !== example
            ? undefined
            : scriptFocus
        }
        loginRequest={loginRequest}
        onDismissLogin={onDismissLogin}
        scriptProblems={scriptProblems}
        stoppedProblemIds={
          scriptState?.stoppedProblemIds ?? noStoppedScriptProblems
        }
        scriptTrace={scriptState?.trace}
        navigateToScript={navigateToScript}
        live={live}
        tagTables={tagTables}
        previewMode={scriptRunning ? "at-rest" : previewMode}
        scenarios={scenarios}
        scenarioReplay={scenarioReplay}
        schemaVersion={schemaVersion}
        catalogueSource={catalogueSource}
        requestedItem={navigation?.item}
        navigate={(use) => navigateToItem(use.screenPath, use.id)}
        setPreviewMode={setPreviewMode}
        paused={paused}
        setPaused={setPaused}
        key={active.sourcePath}
      />
      {scriptCatalog?.apiInventory && scriptCatalog.modules.size > 0 && (
        <ScriptInventoryPanel
          inventory={scriptCatalog.apiInventory}
          onSelect={navigateToScript}
        />
      )}
    </section>
  );
}
