import { appliedGlobals } from "./appliedScriptModules";
import type { ScriptCatalog, ScriptDynamization, ScriptEvent, ScriptTrigger } from "./scriptCatalog";
import { desktopScriptTrustStore, hashScriptModules, type ScriptTrustStore } from "./scriptTrust";

interface ReviewEntry {
  identity: readonly string[];
  path: string;
  source: string;
}

export interface ProjectScriptChange {
  path: string;
  before?: string;
  after?: string;
}

const reviewPrefix = "deifinu:project-script-review:v2:";
const volatileReviews = new Map<string, readonly ReviewEntry[]>();

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalRows<T>(rows: readonly T[]): T[] {
  return rows.map((row) => ({ row, key: JSON.stringify(row) }))
    .sort((left, right) => compare(left.key, right.key)).map(({ row }) => row);
}

function triggerSignature(trigger: ScriptTrigger) {
  switch (trigger.kind) {
    case "automatic": return { kind: trigger.kind, staticTags: trigger.staticTags ?? [] };
    case "cyclic": return { kind: trigger.kind, cycle: trigger.cycle };
    case "tag": return { kind: trigger.kind, tags: trigger.tags };
    case "unknown": return { kind: trigger.kind };
  }
}

function targetSignature(catalog: ScriptCatalog, target: ScriptEvent | ScriptDynamization) {
  const module = target.moduleId === undefined ? undefined : catalog.modules.get(target.moduleId);
  const declared = module?.functions.get(target.functionName);
  return {
    itemId: target.itemId,
    itemType: target.itemType ?? null,
    itemPath: target.itemPath,
    functionName: target.functionName,
    moduleId: target.moduleId ?? null,
    hasSource: target.source !== undefined,
    ...(target.source !== undefined && target.source !== declared && { inlineSource: target.source }),
  };
}

function attachments(catalog: ScriptCatalog, events: readonly ScriptEvent[], dynamics: readonly ScriptDynamization[]) {
  // The runtime uses the first matching Loaded event and schedules property scripts in attachment order.
  return {
    events: events.map((event) => ({ event: event.event, ...targetSignature(catalog, event) })),
    properties: dynamics.map((dynamic) => ({
      property: dynamic.property,
      propertyPath: dynamic.propertyPath,
      trigger: triggerSignature(dynamic.trigger),
      ...targetSignature(catalog, dynamic),
    })),
  };
}

function entriesFor(catalog: ScriptCatalog): ReviewEntry[] {
  const entries: ReviewEntry[] = [];
  for (const [key, module] of catalog.modules) {
    entries.push({ identity: ["module", key, module.id, module.kind, module.path], path: module.path, source: module.source });
  }

  for (const [path, screen] of catalog.screens) {
    if (!screen.events.length && !screen.dynamizations.length && !screen.eventModule && !screen.triggerModule) continue;
    entries.push({
      identity: ["screen", path],
      path: `${path} (script bindings)`,
      source: JSON.stringify({
        eventModuleId: screen.eventModule?.id ?? null,
        triggerModuleId: screen.triggerModule?.id ?? null,
        ...attachments(catalog, screen.events, screen.dynamizations),
      }, null, 2),
    });
  }

  for (const [path, faceplate] of catalog.faceplates) {
    const dynamics = faceplate.dynamizations ?? [];
    if (!faceplate.events.length && !dynamics.length && !faceplate.module) continue;
    entries.push({
      identity: ["faceplate", path],
      path: `${path} (script bindings)`,
      source: JSON.stringify({
        rootItemId: faceplate.rootItemId,
        moduleId: faceplate.module?.id ?? null,
        ...attachments(catalog, faceplate.events, dynamics),
      }, null, 2),
    });
  }

  const globals = appliedGlobals(catalog);
  if (globals.length) {
    entries.push({
      identity: ["global imports"],
      path: "Global script imports",
      source: JSON.stringify(canonicalRows(globals.map(([alias, module]) => ({
        alias, moduleId: module.id,
      }))), null, 2),
    });
  }
  return entries.sort((left, right) => compare(JSON.stringify(left.identity), JSON.stringify(right.identity)));
}

/** Project consent covers source bytes and the wiring that determines when each script runs. */
export function projectScriptTrustHash(catalog: ScriptCatalog): Promise<string | undefined> {
  return hashScriptModules(entriesFor(catalog).map(({ identity, source }) => ({ path: JSON.stringify(identity), source })));
}

export function projectScriptTrustStore(projectKey: string): ScriptTrustStore {
  const scoped = (hash: string) => JSON.stringify(["project-scripts-v2", projectKey, hash]);
  return {
    read: (hash) => desktopScriptTrustStore.read(scoped(hash)),
    write: (hash, decision) => desktopScriptTrustStore.write(scoped(hash), decision),
  };
}

function validEntry(value: unknown): value is ReviewEntry {
  return typeof value === "object" && value !== null && "identity" in value && Array.isArray(value.identity) &&
    value.identity.every((segment: unknown) => typeof segment === "string") &&
    "path" in value && typeof value.path === "string" && "source" in value && typeof value.source === "string";
}

function baselineKey(projectKey: string): string {
  return reviewPrefix + JSON.stringify(projectKey);
}

function readBaseline(projectKey: string): readonly ReviewEntry[] {
  const pending = volatileReviews.get(projectKey);
  if (pending) return pending;
  try {
    const value = globalThis.localStorage.getItem(baselineKey(projectKey));
    if (value !== null) {
      const entries: unknown = JSON.parse(value);
      if (Array.isArray(entries) && entries.every(validEntry)) return entries;
    }
  } catch { /* Storage access can be disabled or a previous entry can be incomplete. */ }
  return [];
}

/** Replace the private comparison baseline without granting permission to run it. */
export function saveProjectScriptReview(projectKey: string, catalog: ScriptCatalog): void {
  const entries = entriesFor(catalog);
  try {
    globalThis.localStorage.setItem(baselineKey(projectKey), JSON.stringify(entries));
    volatileReviews.delete(projectKey);
  } catch {
    volatileReviews.set(projectKey, entries);
  }
}

function byPath(entries: readonly ReviewEntry[]): ReadonlyMap<string, ReviewEntry[]> {
  const grouped = new Map<string, ReviewEntry[]>();
  for (const entry of entries) {
    const existing = grouped.get(entry.path);
    if (existing) existing.push(entry);
    else grouped.set(entry.path, [entry]);
  }
  return grouped;
}

function readableSources(entries: readonly ReviewEntry[], showIdentity: boolean): string | undefined {
  if (!entries.length) return undefined;
  if (!showIdentity) return entries[0]?.source;
  return entries.map(({ identity, source }) => `${identity.join(" · ")}\n${source}`).join("\n\n");
}

export function readProjectScriptReview(projectKey: string, catalog: ScriptCatalog): ProjectScriptChange[] {
  const previous = byPath(readBaseline(projectKey));
  const current = byPath(entriesFor(catalog));
  const paths = [...new Set([...previous.keys(), ...current.keys()])].sort(compare);
  return paths.flatMap((path) => {
    const old = previous.get(path) ?? [];
    const next = current.get(path) ?? [];
    const differentIdentity = old.length === 1 && next.length === 1 &&
      JSON.stringify(old[0]?.identity) !== JSON.stringify(next[0]?.identity);
    const showIdentity = old.length > 1 || next.length > 1 || differentIdentity;
    const before = readableSources(old, showIdentity);
    const after = readableSources(next, showIdentity);
    return before === after ? [] : [{ path, ...(before !== undefined && { before }), ...(after !== undefined && { after }) }];
  });
}
