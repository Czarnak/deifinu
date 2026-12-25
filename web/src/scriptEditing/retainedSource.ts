import type { OpenedBundle } from "../bundle";
import {
  projectSourcePrefix, screenEventSuffix, screenSuffix, screenTriggerSuffix,
} from "../editor/projectScreenLifecycle";
import { entryBytes } from "../editor/projectScreens";
import { MAX_VCI_SOURCE_BYTES } from "../editor/sourceBytes";
import type { LocalTarget } from "./scriptDrafts";

// Each applied preview owns its own immutable entries. Never use a simulator catalog miss as proof of absence.
const paths = new WeakMap<OpenedBundle, Map<string, string | null>>();
const sources = new WeakMap<OpenedBundle, Map<string, Promise<{ text: string; bom: boolean }>>>();

export function companionPath(bundle: OpenedBundle, target: LocalTarget) {
  let names = paths.get(bundle);
  if (!names) {
    names = new Map();
    const retained = bundle.scriptCatalog.retainedPaths ?? new Set([
      ...(bundle.entries?.keys() ?? []), ...(bundle.manifest?.contents.sources ?? []),
    ]);
    for (const path of retained) {
      const lower = path.toLowerCase();
      names.set(lower, names.has(lower) ? null : path);
    }
    paths.set(bundle, names);
  }
  const suffix = target.kind === "event" ? screenEventSuffix : screenTriggerSuffix;
  const path = projectSourcePrefix + target.sourcePath.slice(0, -screenSuffix.length) + suffix;
  return names.get(path.toLowerCase());
}

export function retainedSource(bundle: OpenedBundle, path: string) {
  let cache = sources.get(bundle);
  if (!cache) { cache = new Map(); sources.set(bundle, cache); }
  const cached = cache.get(path);
  if (cached) return cached;
  const read = async () => {
    const entry = bundle.entries.get(path);
    if (!entry || (await entry.byteLength?.() ?? 0) > MAX_VCI_SOURCE_BYTES) throw new Error("Missing or oversized source.");
    const bytes = await entryBytes(entry);
    if (bytes.length > MAX_VCI_SOURCE_BYTES) throw new Error("Oversized source.");
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), bom };
  };
  const result = read();
  cache.set(path, result);
  return result;
}
