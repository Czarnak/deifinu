import type { HostProgress, HostTransport } from "./types";
import type { VciWorkspace } from "./vciSession";

export interface TiaPortal {
  processId: number;
  projectPath: string | null;
  mode: string;
}

export interface TiaDevice {
  deviceName: string;
  softwareName: string;
  typeIdentifier: string | null;
  screenCount: number;
}

export interface TiaAttachment {
  processId: number;
  projectPath: string;
  isModified: boolean;
  devices: TiaDevice[];
  warnings: string[];
}

export interface TiaConnectionStatus {
  attachment: "attached" | "disconnected" | "lost";
  revision: number;
  offlineWorkspaceId: string | null;
}

function parseTiaConnectionStatus(value: unknown): TiaConnectionStatus | null {
  if (typeof value !== "object" || value === null) return null;
  const { attachment, revision, offlineWorkspaceId } = value as Partial<TiaConnectionStatus>;
  if (
    (attachment !== "attached" && attachment !== "disconnected" && attachment !== "lost") ||
    typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
    (offlineWorkspaceId != null && typeof offlineWorkspaceId !== "string")
  ) return null;
  return { attachment, revision, offlineWorkspaceId: offlineWorkspaceId ?? null };
}

export async function getTiaConnectionStatus(transport: HostTransport): Promise<TiaConnectionStatus | null> {
  return parseTiaConnectionStatus(await transport.request<unknown>("host.tia.status"));
}

export async function disconnectTia(transport: HostTransport): Promise<TiaConnectionStatus | null> {
  return parseTiaConnectionStatus(await transport.request<unknown>("host.tia.disconnect", undefined, { timeoutMs: null }));
}

export function subscribeToTiaConnection(
  transport: HostTransport,
  onChange: (status: TiaConnectionStatus) => void,
): (() => void) | undefined {
  return transport.subscribe?.("host.tia.attachmentChanged", (params) => {
    const status = parseTiaConnectionStatus(params);
    if (status) onChange(status);
  });
}

export interface TiaScreen {
  name: string;
  /** Screen group path with "/" between groups; empty at the device's top level. */
  group: string;
}

export interface TiaRead {
  workspace: VciWorkspace;
  compiledFolder: string | null;
  /** Workspace paths of the screens that were asked for. */
  selected: string[];
  deviceName: string;
  softwareName: string;
  exportedScreens: string[];
  warnings: string[];
}

export interface TiaCompileMessage {
  /** Nesting level, 0 for a top-level message. */
  depth: number;
  path: string | null;
  description: string | null;
  state: string | null;
}

export interface TiaCompile {
  deviceName: string;
  softwareName: string;
  /** "Success", "Information", "Warning" or "Error". */
  state: string;
  errorCount: number;
  warningCount: number;
  durationMs: number;
  messages: TiaCompileMessage[];
  messagesTruncated: boolean;
  /** Whether the project had unsaved changes before the compile. */
  isModified: boolean;
  becameModified: boolean;
  saved: boolean;
  /** With save chosen: why the project was not saved. */
  notSavedReason: string | null;
  warnings: string[];
}

export async function listTiaPortals(
  transport: HostTransport,
): Promise<TiaPortal[]> {
  const { portals } = await transport.request<{ portals: TiaPortal[] }>(
    "host.tia.listPortals",
    undefined,
    { timeoutMs: 120_000 },
  );
  return portals;
}

/** Waits without a deadline: TIA Portal may ask the user to allow access first. */
export function attachToTia(
  transport: HostTransport,
  processId: number,
): Promise<TiaAttachment> {
  return transport.request<TiaAttachment>(
    "host.tia.attach",
    { processId },
    { timeoutMs: null },
  );
}

export async function listTiaScreens(
  transport: HostTransport,
  device: string,
): Promise<TiaScreen[]> {
  const { screens } = await transport.request<{ screens: TiaScreen[] }>(
    "host.tia.listScreens",
    { device },
    { timeoutMs: null },
  );
  return screens;
}

/** Reads the screens (or every screen) of the device; the host ends the request on cancel. */
export function readFromTia(
  transport: HostTransport,
  requestId: string,
  device: string,
  screens: "all" | string[],
  onProgress: (progress: HostProgress) => void,
): Promise<TiaRead> {
  return transport.request<TiaRead>(
    "host.tia.read",
    screens === "all"
      ? { device, screens: [], allScreens: true }
      : { device, screens, allScreens: false },
    { timeoutMs: null, requestId, onProgress },
  );
}

/**
 * Compiles the device of the attached project; with save, the host saves the project after a compile without
 * errors and refuses ("project_modified") when it already had unsaved changes. A compile cannot be cancelled.
 */
export function compileInTia(
  transport: HostTransport,
  requestId: string,
  device: string,
  save: boolean,
  onProgress: (progress: HostProgress) => void,
): Promise<TiaCompile> {
  return transport.request<TiaCompile>(
    "host.tia.compile",
    { device, save },
    { timeoutMs: null, requestId, onProgress },
  );
}

export async function cancelTiaRead(
  transport: HostTransport,
  requestId: string,
): Promise<boolean> {
  const { cancelled } = await transport.request<{ cancelled: boolean }>(
    "host.tia.cancelRead",
    { requestId },
  );
  return cancelled;
}
