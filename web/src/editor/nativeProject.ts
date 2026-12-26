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

function acknowledged(response: NativeProjectResponse, recoveryKey: string): NativeProject {
  const project = response?.project;
  if (!project?.sessionId || project.recoveryKey !== recoveryKey || !Array.isArray(project.files)) {
    throw Object.assign(new Error("The desktop app did not confirm the project session."), {
      code: "editor_outcome_unknown",
    });
  }
  return project;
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

type CachedFile = { version: string; bytes: Uint8Array<ArrayBuffer> };

function snapshot(
  transport: HostTransport,
  project: NativeProject,
  candidate = false,
  cached = new Map<string, CachedFile>(),
): ProjectSnapshot {
  const { sessionId, recoveryKey, name, files } = project;
  async function reload(force: boolean): Promise<ProjectSnapshot | null> {
    const { project: latest } = await transport.request<NativeProjectResponse>("host.editor.reload", {
      sessionId, ...(force && { force }),
    });
    return latest && snapshot(transport, latest, true);
  }
  // Preview reads the overlay instead of its original bytes. Retain proven base
  // bytes for the next rebase, never a read callback bound to a retired session.
  function retain(overlays: readonly ProjectChange[] = []) {
    const result = new Map<string, CachedFile>();
    for (const { path } of overlays) {
      const base = cached.get(path);
      if (base) result.set(path, base);
    }
    return result;
  }
  const projectFiles = files.map((file) => {
    const base = cached.get(file.path);
    let bytes = base?.version === file.version ? Promise.resolve(base.bytes) : undefined;
    return {
      ...file,
      readBytes: () => {
        bytes ??= transport.request<{ base64: string }>("host.editor.read", {
          sessionId, path: file.path, version: file.version,
        }).then(({ base64 }) => {
          const value = readBase64(base64);
          cached.set(file.path, { version: file.version, bytes: value });
          return value;
        }).catch((error: unknown) => {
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
      acceptReload: async (overlays?: readonly ProjectChange[]) => {
        const reply = await transport.request<NativeProjectResponse>("host.editor.acceptReload", { sessionId });
        return snapshot(transport, acknowledged(reply, recoveryKey), false, retain(overlays));
      },
    } : {
      save: async (changes: readonly ProjectChange[]) => {
        const reply = await transport.request<NativeProjectResponse>("host.editor.save", {
          sessionId,
          changes: changes.map(({ path, bytes }) => ({ path, base64: bytes === null ? null : writeBase64(bytes) })),
        }, { timeoutMs: 120_000 });
        return snapshot(transport, acknowledged(reply, recoveryKey));
      },
      reload: () => reload(false),
      checkFresh: () => reload(true),
      resetPreviewCache: (overlays?: readonly ProjectChange[]) => snapshot(transport, project, false, retain(overlays)),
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
