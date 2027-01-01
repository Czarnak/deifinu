import { describe, expect, it } from "vitest";
import { readBundle } from "../src/bundle";
import { canEditOpenedBundle, projectFromOpenedBundle } from "../src/editor/projectFromBundle";
import { projectEntries } from "../src/editor/projectFiles";
import { planProjectScreenEdits } from "../src/editor/projectScreenEdits";
import { browserProjectFromEntries } from "../src/editor/projectStorage";
import { projectVciScreen } from "../src/editor/projection";
import { loadExampleEntries } from "../src/examples/loadExample";
import { memoryEntries } from "./helpers";
import { workspacePath, workspaceSource } from "./screenWorkspaceFixture";

async function openScreens(...sources: string[]) {
  const entries: Record<string, string> = {};
  const contents = { screens: [] as string[], sources: [] as string[], faceplates: [], scenarios: [] };
  for (const [index, raw] of sources.entries()) {
    const name = index === 0 ? "Bench" : "Desk";
    const sourcePath = workspacePath.replace("Bench", name);
    const source = raw.replace("Bench:", name + ":");
    const viewPath = `screens/${index}.json`;
    entries[viewPath] = JSON.stringify(projectVciScreen({ source, sourcePath }));
    entries["source/" + sourcePath] = "\uFEFF" + source;
    contents.screens.push(viewPath);
    contents.sources.push("source/" + sourcePath);
  }
  entries["bundle.json"] = JSON.stringify({
    schemaVersion: "0.2", name: "Workspace", createdAt: "2026-01-31T12:00:00Z",
    source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: null },
    languages: [], registry: null, contents,
  });
  const result = await readBundle(memoryEntries(entries));
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  return result.bundle;
}

describe("projectFromOpenedBundle", () => {
  it("limits only the working copy and calculates portable recovery identity from the final bytes", async () => {
    const original = workspaceSource({ left: 700 }).replace(/\r?\n/g, "\r\n");
    const untouched = workspaceSource().replace("Bench:", "Desk:");
    const bundle = await openScreens(original, untouched);
    const fresh = await projectFromOpenedBundle(bundle);
    const bytes = async (path: string) => fresh.files.find((file) => file.path === path)!.readBytes();
    const encoded = (text: string) => new TextEncoder().encode("\uFEFF" + text);
    const path = "source/" + workspacePath;
    expect(await bytes(".editor/baseline/" + path)).toEqual(encoded(original));
    expect(await bytes(path)).toEqual(encoded(original.replace("Left: 700", "Left: 306")));
    expect(await bytes(path.replace("Bench", "Desk"))).toEqual(encoded(untouched));
    expect(fresh.workspaceAdjustments).toMatchObject([{ item: "Plate", before: { x: 700 }, after: { x: 306 } }]);
    const saved = await browserProjectFromEntries(projectEntries(fresh));
    expect(saved.recoveryKey).toBe(fresh.recoveryKey);
    expect(saved.workspaceAdjustments).toBeUndefined();
    const reopened = await readBundle(projectEntries(saved));
    if (!reopened.ok) throw new Error(JSON.stringify(reopened.errors));
    const promotedAgain = await projectFromOpenedBundle(reopened.bundle);
    expect(promotedAgain.workspaceAdjustments).toBeUndefined();
    expect(promotedAgain.recoveryKey).toBe(fresh.recoveryKey);
    expect(reopened.bundle.screens[0]!.root.children[0]!.children[0]!.geometry?.x).toBe(306);
    expect(bundle.screens[0]!.root.children[0]!.children[0]!.geometry?.x).toBe(700);
  });

  it("leaves all originals available when a later screen cannot fit", async () => {
    const bundle = await openScreens(workspaceSource({ left: 700 }), workspaceSource({ width: 901 }));
    await expect(projectFromOpenedBundle(bundle)).rejects.toThrow(/Desk.*Plate/);
    expect(await bundle.entries.get("source/" + workspacePath)!.read()).toContain("Left: 700");
  });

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
