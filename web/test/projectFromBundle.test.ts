import { describe, expect, it } from "vitest";
import { readBundle } from "../src/bundle";
import { canEditOpenedBundle, projectFromOpenedBundle } from "../src/editor/projectFromBundle";
import { projectEntries } from "../src/editor/projectFiles";
import { planProjectScreenEdits } from "../src/editor/projectScreenEdits";
import { loadExampleEntries } from "../src/examples/loadExample";
import { memoryEntries } from "./helpers";

describe("projectFromOpenedBundle", () => {
  it("promotes the built-in V21.1 demo bundle into an editable project snapshot", async () => {
    const entries = await loadExampleEntries("demo");
    const opened = await readBundle(entries);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    expect(canEditOpenedBundle(opened.bundle)).toBe(true);
    const snapshot = await projectFromOpenedBundle(opened.bundle);
    expect(snapshot.name).toBe(opened.bundle.manifest.name);
    expect(snapshot.recoveryKey.startsWith("portable:")).toBe(true);
    expect(snapshot.files.some((file) => file.path === ".editor/project.json")).toBe(true);
    expect(snapshot.files.some((file) => file.path.startsWith(".editor/baseline/source/"))).toBe(true);

    const reopened = await readBundle(projectEntries(snapshot));
    expect(reopened.ok ? [] : reopened.errors).toEqual([]);
    if (!reopened.ok) return;

    const screen = reopened.bundle.screens[0]!;
    const viewPath = reopened.bundle.manifest.contents.screens[0]!;
    const changes = await planProjectScreenEdits(
      projectEntries(snapshot),
      screen,
      viewPath,
      [{ op: "setScreenProperties", width: screen.width + 20 }],
      reopened.bundle,
    );
    expect(changes.length).toBeGreaterThan(0);
  });

  it("rejects schema 0.1 bundles without retained SIMATIC SD sources", async () => {
    const opened = await readBundle(memoryEntries({
      "bundle.json": JSON.stringify({
        schemaVersion: "0.1",
        name: "Legacy read-only",
        createdAt: "2026-01-31T12:00:00Z",
        source: { tiaVersion: "V21", project: null, hmiDevice: null, deviceType: null },
        languages: [],
        registry: null,
        contents: { screens: [], faceplates: [], scenarios: [] },
      }),
    }));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    expect(canEditOpenedBundle(opened.bundle)).toBe(false);
    await expect(projectFromOpenedBundle(opened.bundle)).rejects.toThrow("no retained SIMATIC SD sources");
  });
});
