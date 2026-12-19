import type { ScriptModule } from "./scriptCatalog";
import { scriptPolicy } from "./scriptPolicy";

export function hasProductionScriptPolicy(): boolean {
  return typeof document !== "undefined" && Array.from(document.head.querySelectorAll<HTMLMetaElement>(
    'meta[http-equiv="Content-Security-Policy" i]',
  )).some((meta) => meta.content === scriptPolicy);
}

export type ScriptTrustDecision = "allow" | "deny";
export interface ScriptTrustStore {
  read(hash: string): ScriptTrustDecision | undefined;
  write(hash: string, decision: ScriptTrustDecision): void;
}

const pageDecisions = new Map<string, ScriptTrustDecision>();

export const pageScriptTrustStore: ScriptTrustStore = {
  read: (hash) => pageDecisions.get(hash),
  write: (hash, decision) => { pageDecisions.set(hash, decision); },
};

const trustPrefix = "deifinu:script-trust:v1:";
const fallbackDecisions = new Map<string, ScriptTrustDecision>();

export const desktopScriptTrustStore: ScriptTrustStore = {
  read(hash) {
    const pending = fallbackDecisions.get(hash);
    if (pending !== undefined) return pending;
    try {
      const saved = globalThis.localStorage.getItem(trustPrefix + hash);
      if (saved === "allow" || saved === "deny") return saved;
    } catch { /* Storage access can be disabled. */ }
    return undefined;
  },
  write(hash, decision) {
    try {
      globalThis.localStorage.setItem(trustPrefix + hash, decision);
      fallbackDecisions.delete(hash);
    } catch {
      fallbackDecisions.set(hash, decision);
    }
  },
};

export async function hashScriptModules(modules: Iterable<Pick<ScriptModule, "path" | "source">>,
  subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle): Promise<string | undefined> {
  if (!subtle) return undefined;
  const scripts = [...modules].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 :
    a.source < b.source ? -1 : a.source > b.source ? 1 : 0);
  const bytes = new TextEncoder().encode(JSON.stringify(scripts.map(({ path, source }) => [path, source])));
  try {
    const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return undefined;
  }
}
