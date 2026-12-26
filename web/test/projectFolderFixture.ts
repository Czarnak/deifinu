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
  const write = vi.fn((path: string) => {
    let pending = "";
    return Promise.resolve({
      write(bytes: Uint8Array) {
        pending = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
        return Promise.resolve();
      },
      close() {
        onDisk.set(path, pending);
        return Promise.resolve();
      },
      abort: () => Promise.resolve(),
    });
  });
  function file(path: string) {
    const current = onDisk.get(path);
    if (current === undefined) throw new DOMException("Missing", "NotFoundError");
    return {
      kind: "file",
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
    const getFileHandle = (name: string) => Promise.resolve().then(() => file(prefix + name));
    return {
      kind: "directory",
      getDirectoryHandle,
      getFileHandle,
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
  return { root: directory(""), onDisk, write };
}
