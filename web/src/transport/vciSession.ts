import type { BundleEntry } from "../bundle";
import type { HostTransport } from "./types";

export interface VciWorkspace {
  workspaceId: string;
  screens: {
    path: string;
    name: string;
    diagnostics: string[];
  }[];
  diagnostics: { path: string; message: string }[];
  liveTarget?: { projectPath: string; deviceName: string; softwareName: string } | null;
}

export interface VciSelection {
  selected: string[];
  excluded: string[];
}

export interface CompiledGraphicsReport {
  written: number;
  named: number;
  unnamed: number;
  skipped: number;
  diagnostics: number;
  truncated?: boolean;
}

export interface VciSessionPlan {
  screens: {
    path: string;
    explicit: boolean;
    reasons: { sourcePath: string; reason: string }[];
  }[];
}

export async function pickVciWorkspace(
  transport: HostTransport,
): Promise<VciWorkspace | null> {
  const result = await transport.request<{ workspace: VciWorkspace | null }>(
    "host.vci.pickWorkspace",
    undefined,
    { timeoutMs: null },
  );
  return result.workspace;
}

export async function pickCompiledGraphicsFolder(
  transport: HostTransport,
  workspaceId: string,
): Promise<string | null> {
  const { folder } = await transport.request<{ folder: string | null }>(
    "host.vci.pickCompiledGraphicsFolder", { workspaceId }, { timeoutMs: null },
  );
  return folder;
}

export async function clearCompiledGraphicsFolder(
  transport: HostTransport,
  workspaceId: string,
): Promise<void> {
  await transport.request("host.vci.clearCompiledGraphicsFolder", { workspaceId });
}

interface CompiledFolderState {
  compiledFolder?: string | null;
  compiledWarning?: string | null;
}

type UpdateCompiledFolder = (folder: string | null, warning?: string | null) => void;

export function planVciSession(
  transport: HostTransport,
  workspaceId: string,
  selection: VciSelection,
): Promise<VciSessionPlan> {
  return transport.request<VciSessionPlan>("host.vci.planSession", {
    workspaceId,
    ...selection,
  });
}

export async function buildVciSession(
  transport: HostTransport,
  workspaceId: string,
  selection: VciSelection,
  includeCompiledGraphics = false,
  onCompiledFolder?: UpdateCompiledFolder,
): Promise<BundleEntry[]> {
  const { sessionId, entries, entrySizes, compiledFolder, compiledWarning } = await transport.request<{
    sessionId: string;
    entries: string[];
    entrySizes?: Record<string, number>;
  } & CompiledFolderState>(
    "host.vci.buildSession",
    { workspaceId, ...selection, ...(includeCompiledGraphics ? { includeCompiledGraphics } : {}) },
    { timeoutMs: includeCompiledGraphics ? null : 120_000 },
  );
  if (compiledFolder !== undefined) onCompiledFolder?.(compiledFolder, compiledWarning);
  return entries.map((path) => {
    const size = entrySizes && Object.hasOwn(entrySizes, path) ? entrySizes[path] : undefined;
    const readFile = async (encoding?: "base64"): Promise<string> => {
      const file = await transport.request<{ content: string }>(
        "host.vci.readSessionFile",
        encoding ? { sessionId, path, encoding } : { sessionId, path },
      );
      return file.content;
    };
    return {
      path,
      ...(size === undefined ? {} : { byteLength: () => Promise.resolve(size) }),
      read: () => readFile(),
      readBytes: async () => {
        const binary = atob(await readFile("base64"));
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        return bytes;
      },
    };
  });
}

interface VciSessionExport {
  fileName: string;
  graphics?: CompiledGraphicsReport | null;
  archiveSha256: string | null;
}

export async function exportVciSession(
  transport: HostTransport,
  workspaceId: string,
  selection: VciSelection,
  includeCompiledGraphics = false,
  onCompiledFolder?: UpdateCompiledFolder,
): Promise<VciSessionExport | null> {
  const result = await transport.request<{
    archive: VciSessionExport | null;
  } & CompiledFolderState>(
    "host.vci.exportSession",
    { workspaceId, ...selection, ...(includeCompiledGraphics ? { includeCompiledGraphics } : {}) },
    { timeoutMs: null },
  );
  if (result.compiledFolder !== undefined)
    onCompiledFolder?.(result.compiledFolder, result.compiledWarning);
  return result.archive;
}
