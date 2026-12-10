import { useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import type { BundleScenario } from "../bundle";
import type { Bundle, Scenario } from "../generated/types";
import type { TagStore, WriteResult } from "../render/bindings/tagStore";
import { scenarioSnapshot, type ScenarioReplay } from "../render/view/scenarioReplay";
import { strings } from "../strings";
import { SimulatedUserPicker } from "./SimulatedUserPicker";
import "./simulatorControls.css";

const userText = strings.inspector.simulatedUser;
type SimulatorStore = Pick<TagStore, "applyScenario" | "scenarioValues" | "scenarioInstanceValues"
  | "reset" | "subscribe" | "getSnapshot" | "simulatedUser" | "setSimulatedUser">;
type WriteLogStore = Pick<TagStore, "log" | "subscribe" | "getSnapshot">;

function downloadScenario(scenario: Scenario) {
  const json = JSON.stringify(scenario, null, 2) + "\n";
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  const filename = scenario.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
  link.download = `${filename || "scenario"}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function SimulatorControls({
  store, scope, scenarios, scenarioReplay, schemaVersion, lastUpdateMs, onResetScripts, roleChoices = [], loginRequest,
  onDismissLogin,
}: {
  store: SimulatorStore;
  scope: string;
  scenarios: readonly BundleScenario[];
  scenarioReplay?: ScenarioReplay | undefined;
  schemaVersion: Bundle["schemaVersion"];
  lastUpdateMs?: number | undefined;
  onResetScripts?: (() => void) | undefined;
  roleChoices?: readonly string[] | undefined;
  loginRequest?: object | undefined;
  onDismissLogin?: ((request: object) => void) | undefined;
}) {
  const revision = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [applied, setApplied] = useState<{ path: string; scope: string; revision: number }>();
  const [error, setError] = useState<string>();
  const [warning, setWarning] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const operation = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [editingUser, setEditingUser] = useState(false);
  const [dismissedLogin, setDismissedLogin] = useState<object>();
  useLayoutEffect(() => () => { operation.current?.abort(); }, []);
  const active = applied?.scope === scope && applied.revision === revision ? applied.path : "";
  const user = store.simulatedUser;
  const pendingLogin = loginRequest !== dismissedLogin ? loginRequest : undefined;
  const identity = user === undefined ? userText.defaultIdentity
    : user.name ? userText.identity(user.name, user.roles) : userText.loggedOut;

  function run<T>(start: (signal: AbortSignal) => Promise<T>, finish: (result: T) => void) {
    if (operation.current) return;
    const request = new AbortController();
    operation.current = request;
    setPending(true);
    void start(request.signal).then((result) => {
      if (!request.signal.aborted) finish(result);
    }).catch(() => {
      if (!request.signal.aborted) setError("The scenario operation did not complete.");
    }).finally(() => {
      operation.current = null;
      if (!request.signal.aborted) setPending(false);
    });
  }

  function appliedScenario(path: string, result: WriteResult) {
    if (result.ok) {
      setApplied({ path, scope, revision: store.getSnapshot() });
      setError(undefined);
      onResetScripts?.();
    } else {
      setError(result.error);
    }
  }

  function applyScenario(path: string) {
    const entry = scenarios.find((candidate) => candidate.path === path);
    if (!entry) return;
    setWarning(undefined);
    if (entry.scenario.instances?.length) {
      if (!scenarioReplay) setError("The bundle cannot verify the scenario's faceplate placements.");
      else run((signal) => scenarioReplay.apply(scope, entry.scenario, signal), (result) => appliedScenario(path, result));
      return;
    }
    const values = Object.fromEntries(Object.entries(entry.scenario.values).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value] as const]));
    appliedScenario(path, store.applyScenario(scope, values, [], [], entry.scenario.user));
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setWarning(undefined);
    const instances = store.scenarioInstanceValues(scope);
    if (instances.length) {
      if (!scenarioReplay) setError("The bundle cannot verify the scenario's faceplate placements.");
      else run(() => scenarioReplay.save(scope, trimmed, schemaVersion, instances), (result) => {
        if (result.ok) {
          downloadScenario(result.scenario);
          setSaving(false);
          setError(undefined);
          setWarning(result.warning);
        } else setError(result.error);
      });
      return;
    }
    downloadScenario(scenarioSnapshot(trimmed, schemaVersion, store.scenarioValues(scope), user));
    setSaving(false);
    setError(undefined);
  }

  return (
    <div className="simulator-controls">
      {scenarios.length > 0 && (
        <label>
          Scenario{" "}
          <select aria-label="Scenario" disabled={pending} value={active} onChange={(event) => applyScenario(event.currentTarget.value)}>
            <option value="" disabled>Choose scenario…</option>
            {scenarios.map(({ path, scenario }) => <option key={path} value={path}>{scenario.name}</option>)}
          </select>
        </label>
      )}
      <button type="button" disabled={pending} onClick={() => {
        store.reset();
        onResetScripts?.();
        setApplied(undefined);
        setError(undefined);
        setWarning(undefined);
      }}>Reset to start values</button>
      {!saving && <button type="button" disabled={pending} onClick={() => setSaving(true)}>Save scenario</button>}
      {saving && (
        <form onSubmit={save}>
          <label>
            Scenario name{" "}
            <input required disabled={pending} value={name} onChange={(event) => setName(event.currentTarget.value)} />
          </label>
          <button type="submit" disabled={pending || !name.trim()}>Download scenario</button>
          <button type="button" disabled={pending} onClick={() => setSaving(false)}>Cancel</button>
        </form>
      )}
      {lastUpdateMs !== undefined && (
        <output aria-label="Last update" aria-live="off">Last update {lastUpdateMs.toFixed(1)} ms</output>
      )}
      {error && <span role="alert">{error}</span>}
      {warning && <span role="status">{warning}</span>}
      <div className="simulator-user">
        <span>{identity}</span>
        <button type="button" disabled={pending} onClick={() => setEditingUser(true)}>{userText.edit}</button>
      </div>
      {(editingUser || pendingLogin) && <SimulatedUserPicker user={user} roleChoices={roleChoices} disabled={pending}
        onApply={(selected) => store.setSimulatedUser(selected)}
        onDismiss={() => {
          setEditingUser(false);
          if (pendingLogin !== undefined) {
            setDismissedLogin(pendingLogin);
            onDismissLogin?.(pendingLogin);
          }
        }} />}
    </div>
  );
}

const sourceNames = {
  you: "You",
  scenario: "Scenario",
  "io-field": "I/O field",
  script: "Script",
  timer: strings.inspector.scripts.timer,
} as const;
const pageSize = 100;

export function SimulatorWriteLog({ store }: { store: WriteLogStore }) {
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [limit, setLimit] = useState(pageSize);
  const { log } = store;
  return (
    <details className="simulator-log">
      <summary>Write log ({log.length})</summary>
      {log.length === 0 ? <p>No writes yet.</p> : (
        <div className="simulator-log__table">
          <table>
            <thead>
              <tr><th>Time</th><th>Tag</th><th>Old value</th><th>New value</th><th>Source</th></tr>
            </thead>
            <tbody>
              {log.slice(-limit).reverse().map(({ time, ref, oldValue, newValue, source, scriptName }, index) => {
                const timestamp = new Date(time);
                return (
                  <tr key={log.length - index}>
                    <td><time dateTime={timestamp.toISOString()}>{timestamp.toLocaleTimeString()}</time></td>
                    <th scope="row"><code>{ref.path}</code></th>
                    <td><code>{JSON.stringify(oldValue)}</code></td>
                    <td><code>{JSON.stringify(newValue)}</code></td>
                    <td>{sourceNames[source]}{scriptName && <> · <code>{scriptName}</code></>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {log.length > limit && (
            <button type="button" onClick={() => setLimit((previous) => previous + pageSize)}>Show earlier writes</button>
          )}
        </div>
      )}
    </details>
  );
}
