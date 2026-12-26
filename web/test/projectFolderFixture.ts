import { vi } from "vitest";

export const sourcePath = "Screens/Demo.screen.hmi.yml";
export const sourceFile = `source/${sourcePath}`;
export const viewPath = "screens/0001.json";
export const source = [
  "\ufeff#Version: 2.0",
  "Screens:", "  Demo:", "    ObjectType: HmiScreen", "    Width: 320", "    Height: 240",
  "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "        Items:",
  "          # preserve the first object's comment", "          A:", "            ObjectType: HmiRectangle",
  "            Left: 11 # A left", "            Top: 12 # A top", "            Width: 40", "            Height: 30",
  "          B:", "            ObjectType: HmiRectangle", "            Left: 21 # B left",
  "            Top: 22 # B top", "            Width: 40", "            Height: 30", "",
].join("\r\n");

export function folderFixture(onDisk = new Map([
  ["bundle.json", '{ "name": "Lab", "contents": { "screens": [] } }'],
  [".editor/project.json", '{ "version": 1, "baseline": [] }'],
  [".editor/history.json", "[]"],
  ["source/Edited.screen.hmi.yml", "Name: Edited"],
  ["source/Other.screen.hmi.yml", "Name: Other"],
])) {
  type Phase = "write" | "close" | "closed" | "remove";
  const step = vi.fn<(phase: Phase, path: string) => void | Promise<void>>();
  const identities = new Map<string, symbol>();
  const write = vi.fn((path: string) => {
    let pending = "";
    return Promise.resolve({
      async write(bytes: Uint8Array) {
        await step("write", path);
        pending = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
      },
      async close() {
        await step("close", path);
        onDisk.set(path, pending);
        await step("closed", path);
      },
      abort: () => Promise.resolve(),
    });
  });
  function file(path: string, create = false) {
    if (create && !onDisk.has(path)) {
      onDisk.set(path, "");
      identities.delete(path);
    }
    const current = onDisk.get(path);
    if (current === undefined) throw new DOMException("Missing", "NotFoundError");
    const identity = identities.get(path) ?? Symbol(path);
    identities.set(path, identity);
    return {
      kind: "file",
      identity,
      isSameEntry: (other: { identity: symbol }) => Promise.resolve(other.identity === identity),
      getFile: () => {
        const file = new File([current], path);
        const read = file.arrayBuffer.bind(file);
        file.arrayBuffer = async () => {
          if (current !== onDisk.get(path)) throw new DOMException("Modified file", "NotReadableError");
          return read();
        };
        return Promise.resolve(file);
      },
      createWritable: () => write(path),
    };
  }
  function directory(prefix: string): FileSystemDirectoryHandle {
    if (prefix && ![...onDisk.keys()].some((path) => path.startsWith(prefix))) {
      throw new DOMException("Missing", "NotFoundError");
    }
    const getDirectoryHandle = (name: string) => Promise.resolve().then(() => directory(prefix + name + "/"));
    const getFileHandle = (name: string, options?: { create?: boolean }) =>
      Promise.resolve().then(() => file(prefix + name, options?.create));
    return {
      kind: "directory",
      getDirectoryHandle,
      getFileHandle,
      async removeEntry(name: string) {
        const path = prefix + name;
        await step("remove", path);
        onDisk.delete(path);
        identities.delete(path);
      },
      async *entries() {
        const names = new Set([...onDisk.keys()].filter((path) => path.startsWith(prefix))
          .map((path) => path.slice(prefix.length).split("/")[0]!));
        for (const name of names) {
          const handle = onDisk.has(prefix + name) ? await getFileHandle(name) : await getDirectoryHandle(name);
          yield [name, handle];
        }
      },
    } as unknown as FileSystemDirectoryHandle;
  }
  return { root: directory(""), onDisk, write, step };
}
