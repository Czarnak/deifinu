import type { OpenedBundle } from "../../bundle";
import type { Bundle, Scenario, ScenarioInstance } from "../../generated/types";
import {
  scenarioInstanceScope, type ScenarioInstanceAddress, type ScenarioInstanceRegistration,
  type ScenarioInstanceValues, type SimulatedUser, type TagStore, type WriteResult,
} from "../bindings/tagStore";
import type { ScalarTagValue } from "../bindings/tagInput";
import type { RenderModel } from "../normalize";
import { resolveInstanceRoute } from "./faceplateInstances";

type ScenarioSource = Pick<OpenedBundle, "manifest" | "screens" | "entries">;
type SaveResult = { ok: true; scenario: Scenario; warning?: string } | { ok: false; error: string };

function scalarValues(values: Scenario["values"]): Readonly<Record<string, ScalarTagValue>> {
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, ScalarTagValue] => entry[1] !== undefined));
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : "The bundle could not verify the scenario's faceplate placements.";
}

export function scenarioSnapshot(name: string, bundleVersion: Bundle["schemaVersion"],
  values: Readonly<Record<string, ScalarTagValue>>, user?: SimulatedUser,
  instances: readonly ScenarioInstance[] = []): Scenario {
  const [first, ...others] = instances;
  const instanceValues: Scenario["instances"] = first ? [first, ...others] : undefined;
  const tagOnlyVersion = bundleVersion === "0.1" || bundleVersion === "0.2" || bundleVersion === "0.3"
    ? bundleVersion
    : "0.4";
  return {
    name,
    schemaVersion: user !== undefined ? "0.6" : instanceValues ? "0.5" : tagOnlyVersion,
    values: Object.fromEntries(Object.entries(values)
      .filter(([path]) => user === undefined || path.toLowerCase() !== "@username")),
    ...(instanceValues && { instances: instanceValues }),
    ...(user !== undefined && { user: { name: user.name, roles: [...user.roles] } }),
  };
}

export function createScenarioReplay(model: RenderModel, source: ScenarioSource, store: TagStore) {
  const projectionPaths = new Map(source.screens.flatMap(({ sourcePath }, index) => {
    const path = source.manifest.contents.screens[index];
    return path ? [[sourcePath, path] as const] : [];
  }));
  const hashes = new Map<string, Promise<string>>();

  function contentHash(path: string): Promise<string> {
    const previous = hashes.get(path);
    if (previous) return previous;
    const read = async () => {
      const entry = source.entries.get(path);
      if (!entry || !globalThis.crypto?.subtle) throw new Error("The bundle could not verify the original scenario content.");
      const bytes = entry.readBytes ? await entry.readBytes() : new TextEncoder().encode(await entry.read());
      const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
      return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    const pending = read();
    hashes.set(path, pending);
    return pending;
  }

  async function resolve(address: ScenarioInstanceAddress, scope: string) {
    const route = resolveInstanceRoute(model, address, scope, (sourcePath) => store.screenScope(sourcePath));
    if (route === "cross-device-window") return route;
    if (!route) throw new Error("A scenario faceplate placement is stale or belongs to a different device.");
    const paths = new Set(route.definitions);
    for (const screenPath of route.screens) {
      const projection = projectionPaths.get(screenPath);
      if (!projection) throw new Error("The scenario's original screen projection is unavailable.");
      paths.add(projection);
    }
    const contentHashes = Object.fromEntries(await Promise.all(
      [...paths].sort().map(async (path) => [path, await contentHash(path)] as const),
    ));
    return { registrations: route.registrations, contentHashes };
  }

  return {
    async save(scope: string, name: string, schemaVersion: Bundle["schemaVersion"],
      instances: readonly ScenarioInstanceValues[]): Promise<SaveResult> {
      const values = store.scenarioValues(scope);
      const user = store.simulatedUser;
      if (!instances.length) return { ok: true, scenario: scenarioSnapshot(name, schemaVersion, values, user) };
      const localSnapshots = instances.map(({ rootScreen, route, values: localValues }) => ({
        rootScreen, route: route.map((step) => ({ ...step })), values: { ...localValues },
      }));
      try {
        const snapshots: ScenarioInstance[] = [];
        let omitted = 0;
        for (const { rootScreen, route, values: localValues } of localSnapshots) {
          const current = await resolve({ rootScreen, route }, scope);
          if (current === "cross-device-window") {
            omitted++;
            continue;
          }
          snapshots.push({
            rootScreen, route: route as ScenarioInstance["route"], values: localValues,
            contentHashes: current.contentHashes,
          });
        }
        const scenario = scenarioSnapshot(name, schemaVersion, values, user, snapshots);
        const warning = omitted ? `Skipped ${omitted} faceplate placement${omitted === 1 ? "" : "s"} in windows targeting another HMI device.` : undefined;
        return { ok: true, scenario, ...(warning && { warning }) };
      } catch (cause) {
        return { ok: false, error: errorText(cause) };
      }
    },
    async apply(scope: string, scenario: Scenario, signal?: AbortSignal): Promise<WriteResult> {
      try {
        const registrations = new Map<string, ScenarioInstanceRegistration>();
        const instances: ScenarioInstanceValues[] = [];
        for (const { rootScreen, route, values, contentHashes } of scenario.instances ?? []) {
          signal?.throwIfAborted();
          const address = { rootScreen, route };
          const current = await resolve(address, scope);
          if (current === "cross-device-window") {
            return { ok: false, error: "The scenario references a faceplate in a window targeting another HMI device." };
          }
          const currentKeys = Object.keys(current.contentHashes);
          if (currentKeys.length !== Object.keys(contentHashes).length
            || currentKeys.some((path) => !Object.hasOwn(contentHashes, path) || current.contentHashes[path] !== contentHashes[path])) {
            return { ok: false, error: "The scenario's original screen or faceplate content has changed." };
          }
          for (const registration of current.registrations) {
            registrations.set(scenarioInstanceScope(registration.address), registration);
          }
          instances.push({ ...address, values: scalarValues(values) });
        }
        signal?.throwIfAborted();
        return store.applyScenario(scope, scalarValues(scenario.values), instances, [...registrations.values()], scenario.user);
      } catch (cause) {
        return { ok: false, error: errorText(cause) };
      }
    },
  };
}

export type ScenarioReplay = ReturnType<typeof createScenarioReplay>;
