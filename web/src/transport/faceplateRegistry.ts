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
