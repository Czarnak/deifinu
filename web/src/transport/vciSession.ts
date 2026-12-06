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
}

export interface VciSelection {
  selected: string[];
  excluded: string[];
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
): Promise<BundleEntry[]> {
  const { sessionId, entries, entrySizes } = await transport.request<{
    sessionId: string;
    entries: string[];
    entrySizes?: Record<string, number>;
  }>(
    "host.vci.buildSession",
    { workspaceId, ...selection },
    { timeoutMs: 120_000 },
  );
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

export async function exportVciSession(
  transport: HostTransport,
  workspaceId: string,
  selection: VciSelection,
): Promise<string | null> {
  const result = await transport.request<{
    archive: { fileName: string } | null;
  }>(
    "host.vci.exportSession",
    { workspaceId, ...selection },
    { timeoutMs: null },
  );
  return result.archive?.fileName ?? null;
}
