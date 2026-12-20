import type { BundleEntry } from "../bundle";

const maximumFileBytes = 32 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export function captureEntries(paths: readonly string[]): BundleEntry[] {
  const seen = new Set<string>();
  return paths.map((path) => {
    if (typeof path !== "string" || /[<>:"\\|?*\p{Cc}]/u.test(path) ||
      path.split("/").some((part) => !part || /[. ]$/.test(part))) {
      throw new Error("The capture request contains an invalid bundle path.");
    }

    const key = path.toLowerCase();
    if (seen.has(key)) throw new Error("The capture request contains duplicate bundle paths.");
    seen.add(key);

    const url = "/bundle/" + path.split("/").map(encodeURIComponent).join("/");
    let response: Promise<Uint8Array<ArrayBuffer>> | undefined;
    const load = () => response ??= readEntry(url);
    return {
      path,
      readBytes: load,
      byteLength: async () => (await load()).byteLength,
      read: async () => decoder.decode(await load()),
    };
  });
}

async function readEntry(url: string): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url, { redirect: "error", cache: "no-store" });
  if (!response.ok || response.body === null) throw new Error("The staged bundle file could not be read.");
  if (Number(response.headers.get("content-length")) > maximumFileBytes) {
    await response.body.cancel();
    throw new Error("The staged bundle file exceeds the 32 MiB capture limit.");
  }
  const read = response.body.getReader();
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await read.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maximumFileBytes) {
      await read.cancel();
      throw new Error("The staged bundle file exceeds the 32 MiB capture limit.");
    }
    parts.push(value);
  }
  const content = new Uint8Array(bytes);
  let offset = 0;
  for (const part of parts) {
    content.set(part, offset);
    offset += part.byteLength;
  }
  return content;
}
