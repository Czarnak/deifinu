import type { HostTransport } from "../transport";
import type { ProjectChange, ProjectSnapshot } from "./projectFiles";

interface NativeProject {
  sessionId: string;
  recoveryKey: string;
  name: string;
  files: { path: string; version: string; size?: number }[];
}

interface NativeProjectResponse {
  project: NativeProject | null;
}

function readBase64(encoded: string): Uint8Array<ArrayBuffer> {
  const value = atob(encoded);
  return Uint8Array.from(value, (character) => character.charCodeAt(0));
}

function writeBase64(bytes: Uint8Array<ArrayBuffer>): string {
  const pieces: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 24_576) {
    pieces.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24_576))));
  }
  return pieces.join("");
}

function snapshot(
  transport: HostTransport,
  project: NativeProject,
  candidate = false,
  cachedFiles?: ProjectSnapshot["files"],
): ProjectSnapshot {
  const { sessionId, recoveryKey, name, files } = project;
  async function reload(force: boolean): Promise<ProjectSnapshot | null> {
    const { project: latest } = await transport.request<NativeProjectResponse>("host.editor.reload", {
      sessionId, ...(force && { force }),
    });
    return latest && snapshot(transport, latest, true);
  }
  const projectFiles = cachedFiles ?? files.map((file) => {
    let bytes: Promise<Uint8Array<ArrayBuffer>> | undefined;
    return {
      ...file,
      readBytes: () => {
        bytes ??= transport.request<{ base64: string }>("host.editor.read", {
          sessionId, path: file.path, version: file.version,
        }).then(({ base64 }) => readBase64(base64)).catch((error: unknown) => {
          bytes = undefined;
          throw error;
        });
        return bytes;
      },
    };
  });
  return {
    recoveryKey,
    nativeSessionId: sessionId,
    name,
    files: projectFiles,
    ...(candidate ? {
      acceptReload: async () => {
        const { project: accepted } = await transport.request<NativeProjectResponse>("host.editor.acceptReload", { sessionId });
        if (!accepted) throw new Error("The desktop app did not reload the project.");
        return snapshot(transport, accepted, false, projectFiles);
      },
    } : {
      save: async (changes: readonly ProjectChange[]) => {
        const { project: saved } = await transport.request<NativeProjectResponse>("host.editor.save", {
          sessionId,
          changes: changes.map(({ path, bytes }) => ({ path, base64: bytes === null ? null : writeBase64(bytes) })),
        }, { timeoutMs: 120_000 });
        if (!saved) throw new Error("The desktop app did not return the saved project.");
        return snapshot(transport, saved);
      },
      reload: () => reload(false),
      checkFresh: () => reload(true),
      close: async () => {
        await transport.request("host.editor.close", { sessionId });
      },
    }),
  };
}

export async function pickNativeProject(transport: HostTransport): Promise<ProjectSnapshot | null> {
  const { project } = await transport.request<NativeProjectResponse>("host.editor.open", undefined, { timeoutMs: null });
  return project && snapshot(transport, project);
}

export async function createNativeProject(transport: HostTransport, fromBundle = false): Promise<ProjectSnapshot | null> {
  const { project } = await transport.request<NativeProjectResponse>("host.editor.create",
    fromBundle ? { fromBundle } : undefined, { timeoutMs: null });
  return project && snapshot(transport, project);
}
