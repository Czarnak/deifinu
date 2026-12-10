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
