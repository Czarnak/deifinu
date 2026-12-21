import type { HostTransport } from "./types";

export interface FaceplateRegistryEntry {
  type: string;
  version: string;
  containedType: string;
  contentHash: string;
  missingGraphics: number;
  preferred: boolean;
}

export interface FaceplateRegistrySelection {
  notice: string | null;
  nativeCapture?: boolean;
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
  diagnostics: { path: string; message: string }[];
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
