import type { Bundle, FaceplateDefinition, FaceplateRef, GraphicsIndex, ListsIndex, Scenario, ScreenView } from "../generated/types";
import type { ScriptCatalog } from "../scripts/scriptCatalog";

export type BundleListsIndex = ListsIndex;

/** One file of a selected or dropped folder. `path` includes the folders the browser reports. */
export interface BundleEntry {
  path: string;
  byteLength?(): Promise<number>;
  read(): Promise<string>;
  readBytes?(): Promise<Uint8Array<ArrayBuffer>>;
}

export interface BundleScenario {
  /** Path inside the bundle, as listed in bundle.json. */
  path: string;
  scenario: Scenario;
}

export interface BundleFaceplate {
  reference: FaceplateRef;
  definition: Readonly<FaceplateDefinition>;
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

export interface BundleScreenLibraries {
  /** Qualified library entry name, then export culture. */
  texts: ReadonlyMap<string, Readonly<Record<string, string>>>;
  fonts: ReadonlyMap<string, Readonly<Record<string, string>>>;
}

export interface BundleTag {
  name: string;
  dataType: string;
  startValue?: string;
  /** Optional engineering fields as captured. Numeric conversion depends on the consuming tool. */
  metadata?: Readonly<Record<string, string>>;
  members: readonly BundleTag[];
}

export interface BundleTagTable {
  /** Manifest path of the original YAML file. */
  path: string;
  name: string;
  tags: readonly BundleTag[];
}

export interface BundleTagType {
  path: string;
  name: string;
  members: readonly BundleTag[];
}

export interface BundleSourceDiagnostic {
  path: string;
  message: string;
  severity?: "warning" | "error";
}

export interface OpenedBundle {
  /** Name of the folder that contains bundle.json, or null when the files came without a folder. */
  rootName: string | null;
  manifest: Bundle;
  scenarios: BundleScenario[];
  screens: ScreenView[];
  /** Embedded faceplate definitions keyed by their manifest path. */
  faceplates: ReadonlyMap<string, BundleFaceplate>;
  inventory: BundleInventory | null;
  /** Device graphics for a 0.3 or 0.4 bundle, if the index could be read. */
  graphics?: GraphicsIndex | null;
  graphicsDiagnostics?: readonly BundleSourceDiagnostic[];
  /** Device text and graphic lists for a 0.4 bundle, if the index could be read. */
  lists?: BundleListsIndex | null;
  listDiagnostics?: readonly BundleSourceDiagnostic[];
  /** Declared files retained for lazy asset lookup. The key is bundle-relative. */
  entries: ReadonlyMap<string, BundleEntry>;
  /** Existing editor project opened through the viewer. Keep undeclared files out of asset lookup. */
  editorProjectEntries?: readonly BundleEntry[];
  /** Editor previews also reserve unlisted script paths. Their contents remain unavailable. */
  reservedScriptPaths?: readonly string[];
  /** Libraries are scoped to a screen's sourcePath because exports reuse library and entry names. */
  screenLibraries: ReadonlyMap<string, BundleScreenLibraries>;
  tagTables: readonly BundleTagTable[];
  tagTypes?: readonly BundleTagType[];
  scriptCatalog: ScriptCatalog;
  sourceDiagnostics: readonly BundleSourceDiagnostic[];
}

export type BundleResult =
  { ok: true; bundle: OpenedBundle } | { ok: false; errors: string[] };
