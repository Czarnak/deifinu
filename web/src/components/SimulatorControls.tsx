import { useState, useSyncExternalStore, type FormEvent } from "react";
import type { BundleScenario } from "../bundle";
import type { Scenario } from "../generated/types";
import type { TagStore } from "../render/bindings/tagStore";
import "./simulatorControls.css";

type SimulatorStore = Pick<TagStore, "applyScenario" | "scenarioValues" | "reset" | "subscribe" | "getSnapshot">;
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

export function SimulatorControls({ store, scope, scenarios, schemaVersion, lastUpdateMs }: {
  store: SimulatorStore;
  scope: string;
  scenarios: readonly BundleScenario[];
  schemaVersion: Scenario["schemaVersion"];
  lastUpdateMs?: number | undefined;
}) {
  const revision = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [applied, setApplied] = useState<{ path: string; scope: string; revision: number }>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const active = applied?.scope === scope && applied.revision === revision ? applied.path : "";

  function applyScenario(path: string) {
    const entry = scenarios.find((candidate) => candidate.path === path);
    if (!entry) return;
    const values = Object.fromEntries(Object.entries(entry.scenario.values).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value] as const]));
    const result = store.applyScenario(scope, values);
    if (result.ok) {
      setApplied({ path, scope, revision: store.getSnapshot() });
      setError(undefined);
    } else {
      setError(result.error);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    downloadScenario({ schemaVersion, name: trimmed, values: { ...store.scenarioValues(scope) } });
    setSaving(false);
  }

  return (
    <div className="simulator-controls">
      {scenarios.length > 0 && (
        <label>
          Scenario{" "}
          <select aria-label="Scenario" value={active} onChange={(event) => applyScenario(event.currentTarget.value)}>
            <option value="" disabled>Choose scenario…</option>
            {scenarios.map(({ path, scenario }) => <option key={path} value={path}>{scenario.name}</option>)}
          </select>
        </label>
      )}
      <button type="button" onClick={() => {
        store.reset();
        setApplied(undefined);
        setError(undefined);
      }}>Reset to start values</button>
      {!saving && <button type="button" onClick={() => setSaving(true)}>Save scenario</button>}
      {saving && (
        <form onSubmit={save}>
          <label>
            Scenario name{" "}
            <input required value={name} onChange={(event) => setName(event.currentTarget.value)} />
          </label>
          <button type="submit" disabled={!name.trim()}>Download scenario</button>
          <button type="button" onClick={() => setSaving(false)}>Cancel</button>
        </form>
      )}
      {lastUpdateMs !== undefined && (
        <output aria-label="Last update" aria-live="off">Last update {lastUpdateMs.toFixed(1)} ms</output>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

const sourceNames = {
  you: "You",
  scenario: "Scenario",
  "io-field": "I/O field",
  script: "Script",
} as const;
const pageSize = 100;

export function SimulatorWriteLog({ store }: { store: WriteLogStore }) {
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [limit, setLimit] = useState(pageSize);
  const { log } = store;
  return (
    <details className="simulator-log">
      <summary>Write log ({log.length})</summary>
      {log.some(({ source }) => source === "io-field") && <p className="muted">InputFinished scripts are deferred to M4.</p>}
      {log.length === 0 ? <p>No writes yet.</p> : (
        <div className="simulator-log__table">
          <table>
            <thead>
              <tr><th>Time</th><th>Tag</th><th>Old value</th><th>New value</th><th>Source</th></tr>
            </thead>
            <tbody>
              {log.slice(-limit).reverse().map(({ time, ref, oldValue, newValue, source }, index) => {
                const timestamp = new Date(time);
                return (
                  <tr key={log.length - index}>
                    <td><time dateTime={timestamp.toISOString()}>{timestamp.toLocaleTimeString()}</time></td>
                    <th scope="row"><code>{ref.path}</code></th>
                    <td><code>{JSON.stringify(oldValue)}</code></td>
                    <td><code>{JSON.stringify(newValue)}</code></td>
                    <td>{sourceNames[source]}</td>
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
