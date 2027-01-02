import { describe, expect, it } from "vitest";
import { createNativeProject } from "../src/editor/nativeProject";
import { projectVersion } from "../src/editor/projectFiles";
import type { HostTransport } from "../src/transport";
import { workspacePath, workspaceSource } from "./screenWorkspaceFixture";

const sourcePath = "source/" + workspacePath;
const active = { sessionId: "current", name: "Example", recoveryKey: "native:example", files: [] };

async function desktop(source: string, fault?: "version" | "publish" | "missing" | "stale") {
  const bytes = new TextEncoder().encode("\uFEFF" + source);
  const version = await projectVersion(bytes);
  const screens = [{ name: "Bench", sourcePath, size: bytes.length, version }];
  const calls: string[] = [];
  let changes: { path: string; base64: string }[] = [];
  const host: HostTransport = {
    mode: "desktop",
    async request<T>(method: string, params?: unknown, options?: { timeoutMs?: number | null }) {
      calls.push(method);
      if (method === "host.editor.create") {
        if (params === undefined) return Promise.resolve({ project: active } as T);
        expect(params).toEqual({ fromBundle: true, workspaceIntake: true });
        return Promise.resolve({ provisional: { id: "pending", screens } } as T);
      }
      if (method === "host.editor.intake.read") {
        expect(params).toEqual({ id: "pending", sourcePath, version });
        const copy = bytes.slice();
        if (fault === "version") copy[13] = 0;
        return Promise.resolve({ base64: Buffer.from(copy).toString("base64") } as T);
      }
      if (method === "host.editor.intake.publish") {
        expect(params).toMatchObject({ id: "pending" });
        expect(options?.timeoutMs).toBeNull();
        changes = (params as { changes: typeof changes }).changes;
        if (fault === "publish") return Promise.reject(new Error("project changed"));
        const updated = changes.length && fault !== "stale"
          ? await projectVersion(Uint8Array.from(Buffer.from(changes[0]!.base64, "base64")))
          : version;
        const project = { ...active, files: [{ path: sourcePath, version: updated }] };
        return { project: fault === "missing" ? null : project } as T;
      }
      expect(method).toBe("host.editor.intake.cancel");
      expect(params).toEqual({ id: "pending" });
      return Promise.resolve({} as T);
    },
  };
  return { host, calls, changes: () => changes };
}

describe("desktop editable intake", () => {
  it("only sends changed source bytes and keeps the transient report on the published session", async () => {
    const source = workspaceSource({ left: 700 });
    const bridge = await desktop(source);
    const opened = await createNativeProject(bridge.host, true);
    expect(opened?.nativeSessionId).toBe("current");
    expect(opened?.workspaceAdjustments).toMatchObject([{ sourcePath: workspacePath, item: "Plate", after: { x: 306 } }]);
    expect(bridge.changes()).toEqual([{ path: sourcePath,
      base64: Buffer.from("\uFEFF" + source.replace("Left: 700", "Left: 306")).toString("base64") }]);
    expect(bridge.calls).toEqual(["host.editor.create", "host.editor.intake.read", "host.editor.intake.publish"]);
  });

  it("keeps direct empty creation and submits a no-op batch for ordinary overhangs", async () => {
    const bridge = await desktop(workspaceSource());
    expect((await createNativeProject(bridge.host))?.name).toBe("Example");
    expect(bridge.calls).toEqual(["host.editor.create"]);
    const opened = await createNativeProject(bridge.host, true);
    expect(opened?.workspaceAdjustments).toBeUndefined();
    expect(bridge.calls.at(-1)).toBe("host.editor.intake.publish");
    expect(bridge.changes()).toEqual([]);
  });

  it.each(["version", "publish", "missing", "stale"] as const)("cancels the provisional session on %s failure", async (fault) => {
    const bridge = await desktop(workspaceSource({ left: 700 }), fault);
    await expect(createNativeProject(bridge.host, true)).rejects.toThrow();
    expect(bridge.calls.at(-1)).toBe("host.editor.intake.cancel");
    if (fault === "version") expect(bridge.calls).not.toContain("host.editor.intake.publish");
  });

  it("never tries to publish a partially adjusted project", async () => {
    const bridge = await desktop(workspaceSource({ width: 901 }));
    await expect(createNativeProject(bridge.host, true)).rejects.toThrow(/Bench.*Plate/);
    expect(bridge.calls).toEqual(["host.editor.create", "host.editor.intake.read", "host.editor.intake.cancel"]);
  });
});
