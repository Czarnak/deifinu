import type { Bundle, FaceplateRef, Scenario, ScreenView } from "../generated/types";

/** One file of a selected or dropped folder. `path` includes the folders the browser reports. */
export interface BundleEntry {
  path: string;
  byteLength?(): Promise<number>;
  read(): Promise<string>;
}

export interface BundleScenario {
  /** Path inside the bundle, as listed in bundle.json. */
  path: string;
  scenario: Scenario;
}

export interface BundleFaceplate {
  reference: FaceplateRef;
  definition: Readonly<Record<string, unknown>>;
}

export interface BundleResourceCategory {
  kind: string;
  status: string;
  count: number | null;
  detail: string | null;
}

export interface BundleResourceCoverage {
  scope: "wholeDevice" | "partial" | "unknown";
  languages: string[];
  categories: BundleResourceCategory[];
  referenceIssues: number;
}

export interface BundleFaceplateCoverage {
  resolved: number;
  missing: number;
  conflicts: number;
  types: number;
  missingGraphics: number;
}

export interface BundleInventory {
  resources: BundleResourceCoverage | null;
  faceplates: BundleFaceplateCoverage | null;
}

export interface OpenedBundle {
  /** Name of the folder that contains bundle.json, or null when the files came without a folder. */
  rootName: string | null;
  manifest: Bundle;
  scenarios: BundleScenario[];
  screens: ScreenView[];
  /** Embedded 0.2 definitions keyed by their manifest path. */
  faceplates: ReadonlyMap<string, BundleFaceplate>;
  inventory: BundleInventory | null;
}

export type BundleResult =
  { ok: true; bundle: OpenedBundle } | { ok: false; errors: string[] };
