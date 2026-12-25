export const MAX_VCI_SOURCE_BYTES = 32 * 1024 * 1024;

/** Count UTF-8 bytes up to the supplied budget, returning a larger value once exceeded. */
export function vciSourceBytes(source: string, budget = MAX_VCI_SOURCE_BYTES): number {
  if (source.length > budget) return budget + 1;
  // A surrogate pair becomes one four-byte code point. A lone surrogate becomes U+FFFD.
  // Count without allocating a second copy, and without the browser's TextEncoder in native V8.
  let bytes = 0;
  for (const point of source) {
    const first = point.charCodeAt(0);
    bytes += point.length === 2 ? 4 : first < 0x80 ? 1 : first < 0x800 ? 2 : 3;
    if (bytes > budget) break;
  }
  return bytes;
}

export function checkScriptBytes(source: string, bom = false) {
  const budget = MAX_VCI_SOURCE_BYTES - (bom ? 3 : 0);
  if (vciSourceBytes(source, budget) > budget) {
    throw new RangeError("The complete JavaScript module exceeds the 32 MiB UTF-8 file limit.");
  }
}
