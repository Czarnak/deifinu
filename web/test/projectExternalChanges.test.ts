import { describe, expect, it } from "vitest";
import { readProjectDirectory } from "../src/editor/projectDirectory";
import { externalProjectItemId, rebaseProjectChanges } from "../src/editor/projectExternalChanges";
import { projectEntries, projectVersion, type ProjectChange, type ProjectSnapshot } from "../src/editor/projectFiles";
import { planProjectScreenEdits } from "../src/editor/projectScreenEdits";
import { screenEventSuffix, screenSuffix, screenTriggerSuffix } from "../src/editor/projectScreenLifecycle";
import { projectVciScreen } from "../src/editor/projection";
import type { Bundle, ScreenView } from "../src/generated/types";

import { folderFixture, source, sourceFile, sourcePath, viewPath } from "./projectFolderFixture";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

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
  const header = source.slice(0, source.indexOf("          #"));
  const a = source.slice(header.length, source.indexOf("          B:"));
  const b = source.slice(header.length + a.length);
  const rename = source.replace(" A:", " X:");
  const moved = header + b + [
    "      Layer_1:", "        ObjectType: HmiLayerPart", "        Items:", a,
  ].join("\r\n");
  const grouped = header + [
    "          Group:", "            ObjectType: HmiGroup", "            Items:",
    a.replace(/^ +/gm, "    $&") + b,
  ].join("\r\n");
  const edited = source.replace("11 # A", "15 # A");
  const reordered = header + b + a;

  it.each([
    ["divergent renames", rename, source.replace(" A:", " Y:")],
    ["rename and delete", rename, header + b],
    ["rename and edit", rename, edited],
    ["rename and move to another layer", rename, moved],
    ["move to another layer and edit", moved, edited],
    ["move into a group and rename", grouped, rename],
    ["replace an object and edit it", source.replace("HmiRectangle", "HmiEllipse"), edited],
    ["reorder and rename", reordered, rename],
    ["competing additions", source + a.replace(" A:", " X:"), source + a.replace(" A:", " Y:")],
  ] as const)("requires one screen package choice for %s in either direction", async (_, left, right) => {
    const base = projectFiles(source);
    for (const [ours, theirs] of [[left, right], [right, left]] as const) {
      const local = projectFiles(ours);
      const latest = projectFiles(theirs);
      const before = await snapshot(base);
      const after = await snapshot(latest);
      const pending = localChanges(base, local);
      const detected = await rebaseProjectChanges(before, after, pending);
      const view = JSON.parse(resultingFile(latest, detected.changes, viewPath)!) as ScreenView;
      const names = view.root.children.flatMap((layer) => layer.children.map(({ name }) => name));
      expect(detected.conflicts, `unreviewed objects: ${names.join(", ")}`)
        .toMatchObject([{ id: sourceFile, scope: "package" }]);
      for (const choice of ["local", "external"] as const) {
        const result = await rebaseProjectChanges(before, after, pending, new Map([[sourceFile, choice]]));
        expect(result.conflicts).toEqual([]);
        const chosen = choice === "local" ? local : latest;
        expect(result.changes).toEqual(localChanges(latest, chosen));
      }
    }
  });

  it("converges on identical renames without prompting or writing", async () => {
    const base = projectFiles(source);
    const changed = projectFiles(rename);
    const result = await rebaseProjectChanges(await snapshot(base), await snapshot(changed), localChanges(base, changed));
    expect(result).toMatchObject({ conflicts: [], changes: [] });
  });

  it("reprojects each selected screen from its YAML when the stored views are stale", async () => {
    const base = projectFiles(source);
    const other = source.replace(" A:", " Y:");
    const local = { ...base, [sourceFile]: rename };
    const latest = { ...base, [sourceFile]: other };
    for (const choice of ["local", "external"] as const) {
      const result = await rebaseProjectChanges(await snapshot(base), await snapshot(latest),
        localChanges(base, local), new Map([[sourceFile, choice]]));
      expect(result.conflicts).toEqual([]);
      const expected = projectFiles(choice === "local" ? rename : other);
      expect(JSON.parse(resultingFile(latest, result.changes, viewPath)!)).toEqual(JSON.parse(expected[viewPath]!));
    }
  });

  it("repairs a stale view when both sides converged on the same rename", async () => {
    const base = projectFiles(source);
    const local = projectFiles(rename);
    const latest = { ...base, [sourceFile]: rename };
    const result = await rebaseProjectChanges(await snapshot(base), await snapshot(latest), localChanges(base, local));
    expect(result.conflicts).toEqual([]);
    expect(result.changes.map(({ path }) => path)).toEqual([viewPath]);
    expect(JSON.parse(resultingFile(latest, result.changes, viewPath)!)).toEqual(JSON.parse(local[viewPath]!));
  });

  it("uses a single choice when a draft screen rename reuses the same view path", async () => {
    function draft(name: string, yaml: string): Record<string, string> {
      const path = sourcePath.replace("Demo", name);
      const text = yaml.replace("  Demo:", `  ${name}:`);
      return {
        [`source/${path}`]: text,
        [viewPath]: JSON.stringify(projectVciScreen({ sourcePath: path, source: stripBom(text) })),
        "bundle.json": JSON.stringify({ contents: { sources: [`source/${path}`], screens: [viewPath] } }),
        ".editor/project.json": JSON.stringify({ version: 2, baseline: [], drafts: [{ sourcePath: path, viewPath }] }),
      };
    }
    const base = draft("Demo", source);
    const changed = draft("Demo", rename);
    const moved = draft("Other", source);
    for (const [local, latest] of [[changed, moved], [moved, changed]] as const) {
      const before = await snapshot(base);
      const after = await snapshot(latest);
      const pending = localChanges(base, local);
      const detected = await rebaseProjectChanges(before, after, pending);
      expect(detected.conflicts).toMatchObject([{ id: sourceFile, scope: "package" }]);
      for (const choice of ["local", "external"] as const) {
        const result = await rebaseProjectChanges(before, after, pending, new Map([[sourceFile, choice]]));
        expect(result.conflicts).toEqual([]);
        const chosen = choice === "local" ? local : latest;
        for (const path of new Set([...Object.keys(local), ...Object.keys(latest)])) {
          const value = resultingFile(latest, result.changes, path);
          if (path.endsWith(".json")) expect(JSON.parse(value!)).toEqual(JSON.parse(chosen[path]!));
          else expect(value && stripBom(value)).toBe(chosen[path] && stripBom(chosen[path]));
        }
      }
    }
  });

  it("retains a reorder alongside an edit to a stable object in either direction", async () => {
    const base = projectFiles(source);
    for (const [ours, theirs] of [[reordered, edited], [edited, reordered]] as const) {
      const latest = projectFiles(theirs);
      const result = await rebaseProjectChanges(await snapshot(base), await snapshot(latest), localChanges(base, projectFiles(ours)));
      expect(result.conflicts).toEqual([]);
      expect(result.changes.find(({ path }) => path === sourceFile)?.bytes)
        .toEqual(encoder.encode(reordered.replace("11 # A", "15 # A")));
    }
  });

  it("can still edit a different stable object alongside a single rename", async () => {
    const base = projectFiles(source);
    const bEdited = source.replace("21 # B", "24 # B");
    for (const [ours, theirs] of [[rename, bEdited], [bEdited, rename]] as const) {
      const latest = projectFiles(theirs);
      const result = await rebaseProjectChanges(await snapshot(base), await snapshot(latest), localChanges(base, projectFiles(ours)));
      expect(result.conflicts).toEqual([]);
      expect(result.changes.find(({ path }) => path === sourceFile)?.bytes)
        .toEqual(encoder.encode(rename.replace("21 # B", "24 # B")));
    }
  });

  it.each([screenTriggerSuffix, screenEventSuffix])(
    "keeps a changed %s that reads A with its own screen despite disjoint YAML chunks", async (suffix) => {
      const path = sourceFile.replace(screenSuffix, suffix);
      function withModule(yaml: string, expression = "0") {
        const files = projectFiles(yaml);
        files[path] = `\ufeffexport function B_Read() { return ${expression}; }\r\n`;
        files["bundle.json"] = JSON.stringify({ contents: { sources: [sourceFile, path], screens: [viewPath] } });
        files[viewPath] = JSON.stringify(projectVciScreen({
          sourcePath, source: stripBom(yaml),
          companions: { triggerModule: suffix === screenTriggerSuffix, eventModule: suffix === screenEventSuffix },
        }));
        return files;
      }
      const base = withModule(source);
      const faceplate = source.replace("HmiRectangle", "HmiFaceplateContainer\r\n            ContainedType: Pump_V_1_0");
      const originalFaceplate = withModule(faceplate);
      const changedType = withModule(faceplate.replace("Pump_V_1_0", "Pump_V_2_0"));
      const oldInterface = withModule(faceplate.replace("21 # B", "24 # B"), 'Screen.Items("A").Properties.Speed');
      for (const [local, latest] of [[changedType, oldInterface], [oldInterface, changedType]] as const) {
        const result = await rebaseProjectChanges(await snapshot(originalFaceplate), await snapshot(latest),
          localChanges(originalFaceplate, local));
        expect(result.conflicts).toMatchObject([{ id: sourceFile, scope: "package" }]);
      }
      const renamed = withModule(rename);
      const identical = withModule(rename, 'Screen.Items("X").Left');
      const same = await rebaseProjectChanges(await snapshot(base), await snapshot(identical), localChanges(base, identical));
      expect(same).toMatchObject({ changes: [], conflicts: [] });
      const scripted = withModule(source.replace("21 # B", "24 # B"), 'Screen.Items("A").Left');
      const current = await snapshot(scripted);
      await expect(planProjectScreenEdits(projectEntries(current), JSON.parse(scripted[viewPath]!) as ScreenView,
        viewPath, [{ op: "renameItem", item: "A", name: "X" }])).rejects.toThrow(/Module\.B_Read/u);
      for (const [local, latest] of [[renamed, scripted], [scripted, renamed]] as const) {
        const before = await snapshot(base);
        const after = await snapshot(latest);
        const pending = localChanges(base, local);
        const detected = await rebaseProjectChanges(before, after, pending);
        expect(detected.conflicts).toMatchObject([{ id: sourceFile, scope: "package" }]);
        for (const choice of ["local", "external"] as const) {
          const result = await rebaseProjectChanges(before, after, pending, new Map([[sourceFile, choice]]));
          expect(result.conflicts).toEqual([]);
          const chosen = choice === "local" ? local : latest;
          expect(result.changes).toEqual(localChanges(latest, chosen));
        }
      }
    },
  );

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

  it("rebases a replaced custom view even when its directory was enumerated before the manifest", async () => {
    const custom = "payload/display.json";
    function files(text: string): Record<string, string> {
      return {
        [custom]: projectFiles(text)[viewPath]!,
        [sourceFile]: text,
        "bundle.json": JSON.stringify({ name: "Demo", contents: { screens: [custom], sources: [sourceFile] } }),
        ".editor/project.json": JSON.stringify({ version: 1, baseline: [] }),
      };
    }
    const base = files(source);
    const local = files(source.replace("11 # A", "15 # A"));
    const latest = files(source.replace("22 # B", "26 # B"));
    const { root, onDisk, write } = folderFixture(new Map(Object.entries(base)));
    const read = async () => ({ name: "Demo", recoveryKey: "folder", files: await readProjectDirectory(root) });
    const before = await read();
    for (const path of [custom, sourceFile]) onDisk.set(path, latest[path]!);
    const result = await rebaseProjectChanges(before, await read(), localChanges(base, local));

    expect(result.conflicts).toEqual([]);
    expect(result.changes.map(({ path }) => path).sort()).toEqual([custom, sourceFile]);
    const merged = files(source.replace("11 # A", "15 # A").replace("22 # B", "26 # B"));
    expect(result.changes.find(({ path }) => path === sourceFile)?.bytes).toEqual(encoder.encode(merged[sourceFile]));
    expect(JSON.parse(resultingFile(latest, result.changes, custom)!)).toEqual(JSON.parse(merged[custom]!));
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps unrelated payload files and original baseline bytes file-backed", async () => {
    const baseline = ".editor/baseline/payload/display.json";
    const paths = ["payload/asset.bin", "payload/unlisted.json", baseline];
    const { root, onDisk } = folderFixture();
    onDisk.set("bundle.json", JSON.stringify({ contents: { screens: [baseline] } }));
    for (const path of paths) onDisk.set(path, "old");
    const files = await readProjectDirectory(root);
    for (const path of paths) {
      onDisk.set(path, "new");
      await expect(files.find((file) => file.path === path)!.readBytes()).rejects.toMatchObject({ name: "NotReadableError" });
    }
  });

  it("still fingerprints a malformed external manifest for stale-file comparison", async () => {
    const { root, onDisk } = folderFixture();
    onDisk.set("bundle.json", "{");
    const files = await readProjectDirectory(root);
    expect(files.find(({ path }) => path === "bundle.json")?.version).toBe(await projectVersion(encoder.encode("{")));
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
