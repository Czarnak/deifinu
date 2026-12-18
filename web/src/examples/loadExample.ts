import type { BundleEntry } from "../bundle";

/** Supplies the bundled example to the normal folder and archive reader. */
export async function loadExampleEntries(): Promise<BundleEntry[]> {
  const { default: files } = await import("../generated/render-demo");
  const decoder = new TextDecoder();
  return files.map(({ path, size, base64 }) => {
    const bytes = () => Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    return {
      path,
      byteLength: () => Promise.resolve(size),
      read: () => Promise.resolve(decoder.decode(bytes())),
      readBytes: () => Promise.resolve(bytes()),
    };
  });
}
