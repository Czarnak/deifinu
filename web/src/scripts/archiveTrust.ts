import { MAX_ARCHIVE_BYTES } from "../bundle/fromArchive";

const receiptPrefix = "deifinu:generated-archive:";
const sha256Hex = /^[0-9a-f]{64}$/;

/** Record the exact bytes that the desktop host successfully exported. */
export function rememberDesktopArchive(digest: string): void {
  if (!sha256Hex.test(digest)) return;
  try { globalThis.localStorage.setItem(receiptPrefix + digest, "1"); }
  catch { /* Optional storage is unavailable. Opening the archive will ask for permission. */ }
}

export async function prepareDesktopArchive(archive: Blob): Promise<{ archive: Blob; desktopProduced: boolean }> {
  const unrecognized = { archive, desktopProduced: false };
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || archive.size > MAX_ARCHIVE_BYTES) return unrecognized;
  try {
    const storage = globalThis.localStorage;
    const hasReceipts = Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .some((key) => key?.startsWith(receiptPrefix));
    if (!hasReceipts) return unrecognized;
    const bytes = await archive.arrayBuffer();
    const hash = await subtle.digest("SHA-256", bytes);
    const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (storage.getItem(receiptPrefix + digest) !== "1") return unrecognized;
    return { archive: new Blob([bytes], { type: archive.type }), desktopProduced: true };
  } catch {
    return unrecognized;
  }
}
