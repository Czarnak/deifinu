import { parse } from "acorn";
import { record } from "../render/normalize/values";

export interface InterfaceEventParameter {
  name: string;
  type: string;
  isArray: boolean;
}

export interface InterfaceEvent {
  name: string;
  params: readonly InterfaceEventParameter[];
}

// Keep emitted interface calls distinct from events the scene can dispatch itself.
const sceneEvents = new Set([
  "activated", "deactivated", "tapped", "contexttapped", "keydown", "keyup", "down", "up",
  "inputfinished", "statechanged", "loaded", "unloaded",
  "initialized", "commandfired", "playing", "paused", "stopped", "gesturedetected",
  "alarmstatetapped", "alarmviewbuttontapped", "plccodeviewerbuttontapped", "tiaportalbuttontapped",
]);
const identifier = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u;
const types = new Map([
  ["Bool", 1], ["Int", 3], ["DInt", 4], ["USInt", 6], ["UInt", 7], ["UDInt", 8],
  ["Real", 10], ["LReal", 11], ["String", 14], ["Color", 0x502],
]);

export function isSceneEvent(name: string) {
  return sceneEvents.has(name.toLowerCase());
}

function readParameters(raw: unknown): InterfaceEventParameter[] | undefined {
  if (!Array.isArray(raw)) return;
  const params: InterfaceEventParameter[] = [];
  const names = new Set(["item"]);
  for (const entry of raw) {
    const value = record(entry);
    if (!value) return;
    const { name, typeSpecifier, isArray } = value;
    if (typeof name !== "string" || !identifier.test(name) || names.has(name.toLowerCase()) ||
        typeof isArray !== "boolean" || typeof typeSpecifier !== "string") return;
    const match = /^([a-zA-Z]+)(?:,\s*(0x[\da-f]+))?$/iu.exec(typeSpecifier);
    if (!match?.[1]) return;
    const type = match[1];
    if (!types.has(type) || (match[2] && Number(match[2]) !== types.get(type))) return;
    names.add(name.toLowerCase());
    params.push({ name, type, isArray });
  }
  // Reject reserved words and invalid strict-mode parameters before exposing the declaration.
  try {
    parse(`export async function handler(${params.map(p => p.name).join(",")}) {}`,
      { ecmaVersion: "latest", sourceType: "module" });
  } catch {
    return;
  }
  return params;
}

/** Interface metadata is an optional bundle extension, so validate it independently of the schema. */
export function readInterfaceEvents(declarations: unknown): readonly InterfaceEvent[] {
  if (!Array.isArray(declarations)) return [];
  const events = new Map<string, InterfaceEvent | null>();
  for (const entry of declarations) {
    const value = record(entry);
    const name = value?.name;
    if (typeof name !== "string" || !identifier.test(name)) continue;
    if (isSceneEvent(name)) continue;
    const key = name.toLowerCase();
    const params = events.has(key) ? undefined : readParameters(value?.params);
    events.set(key, params ? { name, params } : null);
  }
  return [...events.values()].filter((event): event is InterfaceEvent => event !== null);
}
