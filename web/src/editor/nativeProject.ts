import type { HostTransport } from "../transport";
import { projectVersion, type ProjectChange, type ProjectSnapshot } from "./projectFiles";
import { withOriginalEncoding } from "./projectScreens";
import { MAX_VCI_SOURCE_BYTES } from "./sourceBytes";
import { planWorkspaceIntake, type WorkspaceAdjustment } from "./workspaceIntake";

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

interface ProvisionalIntake {
  id: string;
  screens: { name: string; sourcePath: string; version: string; size: number }[];
}

async function publishIntake(transport: HostTransport, { id, screens }: ProvisionalIntake): Promise<ProjectSnapshot> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const changes: { path: string; base64: string }[] = [];
  const adjustments: WorkspaceAdjustment[] = [];
  const expected = new Map<string, string>();
  const options = { timeoutMs: 120_000 };
  let total = 0;
  try {
    for (const { name, sourcePath, size, version } of screens) {
      if (!sourcePath.startsWith("source/") || !sourcePath.toLowerCase().endsWith(".screen.hmi.yml") ||
          expected.has(sourcePath) || !Number.isSafeInteger(size) || size < 0 || size > MAX_VCI_SOURCE_BYTES) {
        throw new Error(`Invalid or oversized desktop screen source for ${name}.`);
      }
      expected.set(sourcePath, version);
      const { base64 } = await transport.request<{ base64: string }>(
        "host.editor.intake.read", { id, sourcePath, version }, options,
      );
      if (base64.length !== 4 * Math.ceil(size / 3)) throw new Error(`Unexpected source size for ${name}.`);
      const bytes = readBase64(base64);
      if (bytes.length !== size || await projectVersion(bytes) !== version) {
        throw new Error(`The desktop source for ${name} changed during import.`);
      }
      const source = decoder.decode(bytes);
      const plan = planWorkspaceIntake(source, name, sourcePath.slice("source/".length));
      if (source === plan.source) continue;
      const next = withOriginalEncoding(plan.source, bytes);
      total += next.length;
      if (next.length > MAX_VCI_SOURCE_BYTES || total > 64 * 1024 * 1024) {
        throw new Error("Desktop adjustments exceed the 32 MiB file limit or the 64 MiB batch limit.");
      }
      changes.push({ path: sourcePath, base64: writeBase64(next) });
      expected.set(sourcePath, await projectVersion(next));
      adjustments.push(...plan.adjustments);
    }
    // Publication consumes the stage. A client timeout cannot cancel an in-progress rename.
    const reply = await transport.request<NativeProjectResponse>(
      "host.editor.intake.publish", { id, changes }, { timeoutMs: null },
    );
    const versions = new Map(Array.isArray(reply.project?.files)
      ? reply.project.files.map((file) => [file.path, file.version]) : []);
    if (!reply.project?.sessionId || !reply.project.recoveryKey || !Array.isArray(reply.project.files) ||
        versions.size !== reply.project.files.length || [...expected].some(([path, hash]) => versions.get(path) !== hash)) {
      throw Object.assign(new Error("The desktop app did not confirm project creation. Check the destination before retrying."),
        { code: "editor_outcome_unknown" });
    }
    const project = snapshot(transport, reply.project);
    return adjustments.length ? { ...project, workspaceAdjustments: adjustments } : project;
  } catch (error) {
    // The host may have consumed this ID already. Never close the active session here.
    await transport.request("host.editor.intake.cancel", { id }).catch(() => undefined);
    throw error;
  }
}

export async function createNativeProject(transport: HostTransport, fromBundle = false): Promise<ProjectSnapshot | null> {
  const result = await transport.request<NativeProjectResponse | { provisional: ProvisionalIntake }>(
    "host.editor.create", fromBundle ? { fromBundle, workspaceIntake: true } : undefined, { timeoutMs: null },
  );
  if ("provisional" in result) return publishIntake(transport, result.provisional);
  if (fromBundle && result.project) throw new Error("The desktop app did not stage this import. Check the destination.");
  return result.project && snapshot(transport, result.project);
}
