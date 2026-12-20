import { describe, expect, it } from "vitest";
import { externalProjectItemId, rebaseProjectChanges } from "../src/editor/projectExternalChanges";
import { projectVersion, type ProjectChange, type ProjectSnapshot } from "../src/editor/projectFiles";
import { projectVciScreen } from "../src/editor/projection";
import type { Bundle, ScreenView } from "../src/generated/types";

const sourcePath = "Screens/Demo.screen.hmi.yml";
const sourceFile = `source/${sourcePath}`;
const viewPath = "screens/0001.json";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const source = [
  "\ufeff#Version: 2.0",
  "Screens:", "  Demo:", "    ObjectType: HmiScreen", "    Width: 320", "    Height: 240",
  "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "        Items:",
  "          # preserve the first object's comment", "          A:", "            ObjectType: HmiRectangle",
  "            Left: 11 # A left", "            Top: 12 # A top", "            Width: 40", "            Height: 30",
  "          B:", "            ObjectType: HmiRectangle", "            Left: 21 # B left",
  "            Top: 22 # B top", "            Width: 40", "            Height: 30", "",
].join("\r\n");

function stripBom(text: string): string {
  return text.replace(/^\ufeff/u, "");
}

function projectFiles(contents: string, extra: Record<string, string> = {}): Record<string, string> {
  const screens: Record<string, string> = { [viewPath]: JSON.stringify(projectVciScreen({ sourcePath, source: stripBom(contents) })) };
  const sources: Record<string, string> = { [sourceFile]: contents };
  const drafts: { sourcePath: string; viewPath: string }[] = [];
  for (const [name, path] of Object.entries(extra)) {
    const newSource = `Screens/${name}.screen.hmi.yml`;
    const yaml = contents.replace("  Demo:", `  ${name}:`);
    sources[`source/${newSource}`] = yaml;
    screens[path] = JSON.stringify(projectVciScreen({ sourcePath: newSource, source: stripBom(yaml) }));
    drafts.push({ sourcePath: newSource, viewPath: path });
  }
  return {
    ...screens, ...sources,
    "bundle.json": JSON.stringify({ contents: { sources: Object.keys(sources), screens: Object.keys(screens) } }),
    ".editor/project.json": JSON.stringify({ version: 2, baseline: [], drafts }),
  };
}

async function snapshot(files: Record<string, string>): Promise<ProjectSnapshot> {
  return {
    name: "Demo", recoveryKey: "same-folder",
    files: await Promise.all(Object.entries(files).map(async ([path, text]) => {
      const bytes = encoder.encode(text);
      return { path, version: await projectVersion(bytes), readBytes: () => Promise.resolve(bytes) };
    })),
  };
}

function localChanges(before: Record<string, string>, after: Record<string, string>): ProjectChange[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((path) => {
    const content = after[path];
    return content === before[path] ? [] : [{ path, bytes: content === undefined ? null : encoder.encode(content) }];
  });
}

function resultingFile(latest: Record<string, string>, changes: readonly ProjectChange[], path: string): string | undefined {
  const pending = changes.find((change) => change.path === path);
  return pending ? pending.bytes === null ? undefined : decoder.decode(pending.bytes) : latest[path];
}

describe("rebasing app edits after an external project change", () => {
  it("merges different objects on one screen and regenerates the projection without reserializing YAML", async () => {
    const base = projectFiles(source);
    const local = projectFiles(source.replace("11 # A", "15 # A"));
    const latest = projectFiles(source.replace("22 # B", "26 # B"));
    const result = await rebaseProjectChanges(await snapshot(base), await snapshot(latest), localChanges(base, local));

    expect(result.conflicts).toEqual([]);
    expect(result.external).toContain(externalProjectItemId(sourcePath, ["Layer_0", "B"]));
    expect(result.externalPaths).toContain(sourceFile);
    const edited = result.changes.find(({ path }) => path === sourceFile)?.bytes;
    expect(edited).toEqual(encoder.encode(source.replace("11 # A", "15 # A").replace("22 # B", "26 # B")));
    const view = JSON.parse(resultingFile(latest, result.changes, viewPath)!) as ScreenView;
    expect(view.root.children[0]!.children.map((item) => item.geometry))
      .toMatchObject([{ x: 15, y: 12 }, { x: 21, y: 26 }]);
  });

  it("prompts for the same object even when the changed properties differ", async () => {
    const base = projectFiles(source);
    const local = projectFiles(source.replace("11 # A", "15 # A").replace("21 # B", "35 # B"));
    const latest = projectFiles(source.replace("12 # A", "18 # A"));
    const [before, after] = await Promise.all([snapshot(base), snapshot(latest)]);
    const pending = localChanges(base, local);
    const id = externalProjectItemId(sourcePath, ["Layer_0", "A"]);
    const detected = await rebaseProjectChanges(before, after, pending);
    expect(detected.conflicts).toEqual([{ id, label: `${sourcePath} · Layer_0 / A` }]);

    for (const selection of ["local", "external"] as const) {
      const result = await rebaseProjectChanges(before, after, pending, new Map([[id, selection]]));
      expect(result.conflicts).toEqual([]);
      const text = resultingFile(latest, result.changes, sourceFile);
      expect(text).toContain("35 # B");
      expect(text).toContain(selection === "local" ? "15 # A left" : "11 # A left");
      expect(text).toContain(selection === "local" ? "12 # A top" : "18 # A top");
    }
  });

  it("keeps independent new draft sources when the app and CLI allocated the same view filename", async () => {
    const base = projectFiles(source);
    const local = projectFiles(source, { Local: "screens/0002.json" });
    const latest = projectFiles(source, { Agent: "screens/0002.json" });
    const result = await rebaseProjectChanges(await snapshot(base), await snapshot(latest), localChanges(base, local));

    expect(result.conflicts).toEqual([]);
    const { contents } = JSON.parse(resultingFile(latest, result.changes, "bundle.json")!) as Bundle;
    expect(contents.screens).toEqual([viewPath, "screens/0003.json", "screens/0002.json"]);
    expect(contents.sources).toEqual([sourceFile, "source/Screens/Local.screen.hmi.yml", "source/Screens/Agent.screen.hmi.yml"]);
    expect((JSON.parse(resultingFile(latest, result.changes, "screens/0003.json")!) as ScreenView).name).toBe("Local");
    expect((JSON.parse(resultingFile(latest, result.changes, "screens/0002.json")!) as ScreenView).name).toBe("Agent");
    const { drafts } = JSON.parse(resultingFile(latest, result.changes, ".editor/project.json")!) as { drafts: unknown };
    expect(drafts).toEqual(expect.arrayContaining([
      { sourcePath: "Screens/Local.screen.hmi.yml", viewPath: "screens/0003.json" },
      { sourcePath: "Screens/Agent.screen.hmi.yml", viewPath: "screens/0002.json" },
    ]));
  });
});
