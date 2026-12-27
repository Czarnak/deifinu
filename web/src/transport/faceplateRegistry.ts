import type { HostTransport } from "./types";

export interface FaceplateDiagnostic {
  path: string;
  message: string;
  code?: string;
  severity?: string;
  containedType?: string | null;
}

// Missing severity from an older host and unknown codes both stay blocking.
export function isSimulationWarning(issue: FaceplateDiagnostic): boolean {
  return issue.severity === "warning" && (
    issue.code === "rdf-tag-quality" || issue.code === "rdf-bidirectional-write" ||
    issue.code === "rdf-authorization-restricted"
  );
}

export interface FaceplateRegistryEntry {
  type: string;
  version: string;
  containedType: string;
  contentHash: string;
  missingGraphics: number;
  preferred: boolean;
  warnings?: FaceplateDiagnostic[];
}

export interface FaceplateRegistrySelection {
  notice: string | null;
  registry: {
    registryId: string;
    name: string;
    isDefault: boolean;
    canRemember: boolean;
    entries: FaceplateRegistryEntry[];
  } | null;
}

export interface FaceplateImportReport {
  added: number;
  existing: number;
  conflicts: number;
  diagnostics: FaceplateDiagnostic[];
}

export interface CompiledFaceplateCapturePreview {
  reviewId: string;
  inspection: {
    selectedType: string | null;
    review: {
      definitions: {
        type: string;
        version: string;
        containedType: string;
        contentHash: string;
        candidateHashes: string[];
        selectedHash: string | null;
        requiresSelection: boolean;
      }[];
      diagnostics: FaceplateImportReport["diagnostics"];
    };
    dependencies: {
      definitionHash: string;
      dependencies: {
        reference: {
          kind: string;
          name: string | null;
          objectId: number | null;
          elementId: number | null;
        };
        sha256: string;
      }[];
    }[];
    differences: {
      contentHash: string;
      baselineHash: string | null;
      changedSections: string[];
      changedGraphics: number;
    }[];
  };
}

export function getFaceplateRegistry(
  transport: HostTransport,
): Promise<FaceplateRegistrySelection> {
  return transport.request("host.faceplates.registry");
}

export function pickFaceplateRegistry(
  transport: HostTransport,
): Promise<FaceplateRegistrySelection> {
  return transport.request("host.faceplates.pickRegistry", undefined, {
    timeoutMs: null,
  });
}

export function importFaceplateCapture(
  transport: HostTransport,
  registryId: string,
): Promise<{
  selection: FaceplateRegistrySelection;
  import: FaceplateImportReport | null;
}> {
  return transport.request(
    "host.faceplates.importCapture",
    { registryId },
    { timeoutMs: null },
  );
}

export function inspectCompiledFaceplateCapture(
  transport: HostTransport,
  registryId: string,
  containedType?: string,
): Promise<{
  selection: FaceplateRegistrySelection;
  preview: CompiledFaceplateCapturePreview | null;
}> {
  return transport.request(
    "host.faceplates.inspectCompiledCapture",
    containedType ? { registryId, containedType } : { registryId },
    { timeoutMs: null },
  );
}

export function registerCompiledFaceplateCapture(
  transport: HostTransport,
  registryId: string,
  reviewId: string,
  choices: Record<string, string>,
): Promise<{
  selection: FaceplateRegistrySelection;
  import: FaceplateImportReport;
}> {
  return transport.request("host.faceplates.registerCompiledCapture", { registryId, reviewId, choices }, {
    timeoutMs: null,
  });
}

export function discardCompiledFaceplateCapture(
  transport: HostTransport,
  registryId: string,
  reviewId: string,
): Promise<FaceplateRegistrySelection> {
  return transport.request("host.faceplates.discardCompiledCapture", { registryId, reviewId });
}

export function rememberFaceplateRegistry(
  transport: HostTransport,
  registryId: string,
): Promise<FaceplateRegistrySelection> {
  return transport.request("host.faceplates.rememberRegistry", { registryId });
}

export function clearFaceplateRegistry(
  transport: HostTransport,
  registryId: string,
): Promise<FaceplateRegistrySelection> {
  return transport.request("host.faceplates.clearRegistry", { registryId });
}

export function chooseFaceplateContent(
  transport: HostTransport,
  registryId: string,
  containedType: string,
  contentHash: string,
): Promise<FaceplateRegistrySelection> {
  return transport.request("host.faceplates.chooseContent", {
    registryId,
    containedType,
    contentHash,
  });
}

export interface RegistryFaceplatePackageChild {
  itemId: string;
  type: string;
  version: string;
  containedType: string;
  contentHash: string;
}

export interface RegistryFaceplatePackageEntry {
  type: string;
  version: string;
  containedType: string;
  contentHash: string;
  versionGuid: string | null;
  children: RegistryFaceplatePackageChild[];
  files: { relativePath: string; base64: string }[];
}

export interface RegistryFaceplatePackage {
  registryName: string;
  root: { containedType: string; contentHash: string };
  entries: RegistryFaceplatePackageEntry[];
}

export function readRegistryFaceplatePackage(
  transport: HostTransport,
  registryId: string,
  containedType: string,
  contentHash?: string,
): Promise<RegistryFaceplatePackage> {
  return transport.request("host.faceplates.readPackage", {
    registryId,
    containedType,
    ...(contentHash !== undefined && { contentHash }),
  });
}
