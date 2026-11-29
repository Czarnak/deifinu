import type { Bundle, Scenario, ScreenView } from "../generated/types";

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

export interface OpenedBundle {
  /** Name of the folder that contains bundle.json, or null when the files came without a folder. */
  rootName: string | null;
  manifest: Bundle;
  scenarios: BundleScenario[];
  screens: ScreenView[];
}

export type BundleResult =
  { ok: true; bundle: OpenedBundle } | { ok: false; errors: string[] };
