import { useCallback, useSyncExternalStore } from "react";
import type { Origin, Problem, Severity } from "../language/contracts";
import { filterProblems, rules, type Profile, type RuleId } from "../language/rules";
import { record } from "../render/normalize/values";

type Advisory = Exclude<Severity, "error">;
type Overrides = Partial<Record<RuleId, boolean>>;
export interface Preferences {
  profile: Profile;
  overrides: Partial<Record<Profile, Overrides>>;
  hiddenSeverities: readonly Advisory[];
  hiddenOrigins: readonly Origin[];
}

export const preferenceKey = "deifinu:script-checks:v1";
export const profiles: readonly Profile[] = ["essential", "recommended", "strict"];
export const severities: readonly Advisory[] = ["warning", "information", "hint"];
export const origins: readonly Origin[] = [...new Set(rules.map(rule => rule.origin))];
export const defaultPreferences: Preferences = {
  profile: "recommended", overrides: {}, hiddenSeverities: [], hiddenOrigins: [],
};

/** Ignore settings from other versions, arbitrary project strings and unknown rule IDs. */
export function parsePreferences(raw: string | null): Preferences {
  if (!raw || raw.length > 16_384) return defaultPreferences;
  try {
    const saved = record(JSON.parse(raw));
    if (!saved) return defaultPreferences;
    const overrides: Preferences["overrides"] = {};
    for (const profile of profiles) {
      const entries = record(record(saved.overrides)?.[profile]);
      if (!entries) continue;
      const known: Overrides = {};
      for (const { id } of rules) {
        const value = entries[id];
        if (typeof value === "boolean") known[id] = value;
      }
      if (Object.keys(known).length) overrides[profile] = known;
    }
    return {
      profile: profiles.find(p => p === saved.profile) ?? defaultPreferences.profile,
      overrides,
      hiddenSeverities: severities.filter(s => Array.isArray(saved.hiddenSeverities) && saved.hiddenSeverities.includes(s)),
      hiddenOrigins: origins.filter(o => Array.isArray(saved.hiddenOrigins) && saved.hiddenOrigins.includes(o)),
    };
  } catch { return defaultPreferences; }
}

interface Snapshot { settings: Preferences; persisted: boolean }
let current: Snapshot | undefined;
const listeners = new Set<() => void>();

function snapshot() {
  if (!current) {
    try { current = { settings: parsePreferences(localStorage.getItem(preferenceKey)), persisted: true }; }
    catch { current = { settings: defaultPreferences, persisted: false }; }
  }
  return current;
}

function publish(settings: Preferences, persisted: boolean) {
  current = { settings, persisted };
  for (const notify of listeners) notify();
}

function onStorage(event: StorageEvent) {
  if (event.key === preferenceKey || event.key === null) publish(parsePreferences(event.newValue), true);
}

function subscribe(notify: () => void) {
  if (!listeners.size) window.addEventListener("storage", onStorage);
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

export function savePreferences(settings: Preferences) {
  let persisted = true;
  try { localStorage.setItem(preferenceKey, JSON.stringify(settings)); }
  catch { persisted = false; }
  publish(settings, persisted);
}

export function usePreferenceSnapshot() {
  return useSyncExternalStore(subscribe, snapshot);
}

/** Filter presentation only. The worker and final validation always see the complete script. */
export function useLanguagePreferences() {
  const { settings } = usePreferenceSnapshot();
  return useCallback((problems: readonly Problem[]): readonly Problem[] => {
    const { profile, overrides, hiddenSeverities, hiddenOrigins } = settings;
    const enabled = filterProblems(problems, profile, overrides[profile]);
    return enabled.filter(p => p.severity === "error" ||
      (!hiddenSeverities.includes(p.severity) && !hiddenOrigins.includes(p.origin)));
  }, [settings]);
}
