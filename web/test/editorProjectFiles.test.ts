import { describe, expect, it } from "vitest";
import {
  invertProjectChanges, mergeProjectChanges, projectEntries, projectRecoveryState, projectVersion, projectVersions,
  type ProjectSnapshot,
} from "../src/editor/projectFiles";

const encode = (text: string) => new TextEncoder().encode(text);
const project: ProjectSnapshot = {
  name: "Lab",
  recoveryKey: "test",
  files: [
    { path: "bundle.json", version: "original manifest", readBytes: () => Promise.resolve(encode("original")) },
    { path: "screens/old.json", version: "old view", readBytes: () => Promise.resolve(encode("old")) },
    { path: ".editor/baseline/source/Test.yml", version: "baseline", readBytes: () => Promise.resolve(encode("TIA")) },
  ],
};

describe("editor project working files", () => {
  it("uses the draft for preview and retains original files outside the edit", async () => {
    const entries = projectEntries(project, [
      { path: "bundle.json", bytes: encode("new") },
      { path: "screens/old.json", bytes: null },
      { path: "screens/copy.json", bytes: encode("copy") },
    ]);

    expect(await Promise.all(entries.map(async (entry) => [entry.path, await entry.read()]))).toEqual([
      ["bundle.json", "new"], [".editor/baseline/source/Test.yml", "TIA"], ["screens/copy.json", "copy"],
    ]);
    expect(await project.files.at(0)?.readBytes()).toEqual(encode("original"));
  });

  it("restores only a draft based on the exact project revision", async () => {
    const draft = { versions: projectVersions(project), changes: [{ path: "bundle.json", bytes: encode("draft") }] };
    expect(await projectRecoveryState(project, draft)).toBe("available");
    const changed = { ...project, files: [...project.files, {
      path: "source/new.yml", version: "created by CLI", readBytes: () => Promise.resolve(encode("new")),
    }] };
    expect(await projectRecoveryState(changed, draft)).toBe("conflict");
  });

  it("recognizes a save completed just before the app closed", async () => {
    const bytes = encode("saved draft");
    const changes = [{ path: "bundle.json", bytes }, { path: "screens/old.json", bytes: null }];
    const saved = { ...project, files: [
      { path: "bundle.json", version: await projectVersion(bytes), readBytes: () => Promise.resolve(bytes) },
      ...project.files.filter(({ path }) => path.startsWith(".editor/")),
    ] };
    expect(await projectRecoveryState(saved, { versions: projectVersions(project), changes })).toBe("saved");
  });

  it("drops file changes when an edit restores the opened revision", async () => {
    const bytes = encode("opened");
    const opened = { ...project, files: [
      { path: "bundle.json", version: await projectVersion(bytes), readBytes: () => Promise.resolve(bytes) },
    ] };
    const earlier = [{ path: "bundle.json", bytes: encode("new") }, { path: "screens/new.json", bytes: encode("draft") }];
    const edit = [{ path: "bundle.json", bytes }, { path: "screens/new.json", bytes: null }];
    expect(await mergeProjectChanges(opened, earlier, edit)).toEqual([]);
  });

  it("can undo an edit after the project snapshot has advanced to the saved files", async () => {
    const old = encode("opened from disk");
    const edited = encode("first edit");
    const saved = encode("second edit");
    const oldScreen = { path: "screens/old.json", version: await projectVersion(old), readBytes: () => Promise.resolve(old) };
    const opened = { ...project, files: [oldScreen] };
    const first = [{ path: oldScreen.path, bytes: edited }];
    const second = [{ path: oldScreen.path, bytes: saved }, { path: "screens/new.json", bytes: saved }];
    const firstUndo = await invertProjectChanges(opened, [], first);
    const secondUndo = await invertProjectChanges(opened, first, second);
    const savedVersion = await projectVersion(saved);
    const reopened = { ...project, files: second.map(({ path }) => ({
      path, version: savedVersion, readBytes: () => Promise.resolve(saved),
    })) };
    const afterFirstUndo = await mergeProjectChanges(reopened, [], secondUndo);
    expect(afterFirstUndo).toEqual([{ path: oldScreen.path, bytes: edited }, { path: "screens/new.json", bytes: null }]);
    expect(await mergeProjectChanges(reopened, afterFirstUndo, firstUndo)).toEqual([
      { path: oldScreen.path, bytes: old }, { path: "screens/new.json", bytes: null },
    ]);
  });
});
