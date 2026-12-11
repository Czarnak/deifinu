import type { BundleEntry } from "./types";

const MIB = 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 128 * MIB;
const MAX_TOTAL_BYTES = 128 * MIB;
const MAX_FILE_BYTES = 32 * MIB;
const MAX_DIRECTORY_BYTES = 16 * MIB;
const MAX_ENTRIES = 8192;

// Classic ZIP record lengths and signatures, in little-endian order.
const END_SIZE = 22;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;
const DESCRIPTOR_FLAG = 0x0008;
const SUPPORTED_FLAGS = 0x080e; // UTF-8 names, data descriptor, deflate level.
const END_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const DESCRIPTOR_SIGNATURE = 0x08074b50;

interface ZipDirectory {
  offset: number;
  length: number;
  count: number;
}

interface ZipEntry {
  path: string;
  name: Uint8Array;
  isDirectory: boolean;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  offset: number;
}

function invalidZip(): Error {
  return new Error("Invalid or incomplete ZIP bundle.");
}

async function viewOf(archive: Blob, start: number, end: number): Promise<DataView> {
  return new DataView(await archive.slice(start, end).arrayBuffer());
}

async function locateDirectory(archive: Blob): Promise<ZipDirectory> {
  // The end record can precede an optional comment of up to 65,535 bytes.
  const tailStart = Math.max(0, archive.size - END_SIZE - 0xffff);
  const tail = await viewOf(archive, tailStart, archive.size);
  for (let end = tail.byteLength - END_SIZE; end >= 0; end--) {
    if (
      tail.getUint32(end, true) !== END_SIGNATURE
      || end + END_SIZE + tail.getUint16(end + 20, true) !== tail.byteLength
    ) {
      continue;
    }
    const count = tail.getUint16(end + 10, true);
    const length = tail.getUint32(end + 12, true);
    const offset = tail.getUint32(end + 16, true);
    if (
      tail.getUint32(end + 4, true) !== 0
      || tail.getUint16(end + 8, true) !== count
      || count === 0xffff
      || offset === 0xffffffff
      || length === 0xffffffff
    ) {
      throw new Error("Multi-volume and ZIP64 bundles are unsupported.");
    }
    if (offset + length !== tailStart + end) throw invalidZip();
    if (count > MAX_ENTRIES || length > MAX_DIRECTORY_BYTES) {
      throw new Error("The ZIP bundle contains too many entries or too much directory metadata.");
    }
    return { offset, length, count };
  }
  throw invalidZip();
}

function readPath(name: Uint8Array): string {
  let path: string;
  try {
    path = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(name);
  } catch {
    throw new Error("The ZIP bundle contains an invalid UTF-8 path.");
  }
  const inner = path.endsWith("/") ? path.slice(0, -1) : path;
  if (
    /[<>:"\\|?*]/.test(inner)
    || [...inner].some((character) => character.charCodeAt(0) < 32)
    || inner.split("/").some((segment) => segment === "" || /[. ]$/.test(segment))
  ) {
    throw new Error("The ZIP bundle contains an unsafe path.");
  }
  return path;
}

async function readDirectory(archive: Blob, directory: ZipDirectory): Promise<ZipEntry[]> {
  const central = await viewOf(archive, directory.offset, directory.offset + directory.length);
  const entries = new Map<string, ZipEntry>();
  let position = 0;
  let total = 0;
  for (let index = 0; index < directory.count; index++) {
    if (
      position + CENTRAL_SIZE > central.byteLength
      || central.getUint32(position, true) !== CENTRAL_SIGNATURE
    ) {
      throw invalidZip();
    }
    const nameSize = central.getUint16(position + 28, true);
    const extraSize = central.getUint16(position + 30, true);
    const commentSize = central.getUint16(position + 32, true);
    const next = position + CENTRAL_SIZE + nameSize + extraSize + commentSize;
    if (nameSize === 0 || next > central.byteLength || central.getUint16(position + 34, true) !== 0) {
      throw invalidZip();
    }

    const flags = central.getUint16(position + 8, true);
    const method = central.getUint16(position + 10, true);
    if ((flags & ~SUPPORTED_FLAGS) !== 0 || (method !== 0 && method !== 8)) {
      throw new Error("The ZIP bundle uses encryption or an unsupported compression method.");
    }
    const name = new Uint8Array(central.buffer, position + CENTRAL_SIZE, nameSize);
    const path = readPath(name);
    const isDirectory = path.endsWith("/");
    const offset = central.getUint32(position + 42, true);
    const compressedSize = central.getUint32(position + 20, true);
    const size = central.getUint32(position + 24, true);
    const crc = central.getUint32(position + 16, true);
    const host = central.getUint8(position + 5);
    const unixType = central.getUint32(position + 38, true) >>> 28;
    if ((host === 3 || host === 19) && unixType !== 0 && unixType !== (isDirectory ? 4 : 8)) {
      throw new Error("The ZIP bundle contains a symbolic link or a special file.");
    }
    if ((isDirectory && size !== 0) || (method === 0 && size !== compressedSize)) throw invalidZip();
    if (offset + LOCAL_SIZE + compressedSize > directory.offset) throw invalidZip();
    total += size;
    if (size > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES) {
      throw new Error("The expanded ZIP bundle exceeds the supported size limit.");
    }

    const key = (isDirectory ? path.slice(0, -1) : path).toLowerCase();
    if (entries.has(key)) throw new Error("The ZIP bundle contains duplicate paths.");
    entries.set(key, { path, name, isDirectory, flags, method, crc, compressedSize, size, offset });
    position = next;
  }
  if (position !== central.byteLength) throw invalidZip();

  for (const key of entries.keys()) {
    for (let slash = key.lastIndexOf("/"); slash >= 0; slash = key.lastIndexOf("/", slash - 1)) {
      if (entries.get(key.slice(0, slash))?.isDirectory === false) {
        throw new Error("The ZIP bundle contains a path used as both a file and a directory.");
      }
    }
  }
  return [...entries.values()];
}

function matchesSizes(record: DataView, start: number, entry: ZipEntry): boolean {
  return record.getUint32(start, true) === entry.crc
    && record.getUint32(start + 4, true) === entry.compressedSize
    && record.getUint32(start + 8, true) === entry.size;
}

async function locateFile(
  archive: Blob,
  entry: ZipEntry,
  limit: number,
): Promise<{ start: number; end: number }> {
  const headerEnd = entry.offset + LOCAL_SIZE + entry.name.length;
  if (headerEnd > limit) throw invalidZip();
  const header = await viewOf(archive, entry.offset, headerEnd);
  if (
    header.getUint32(0, true) !== LOCAL_SIGNATURE
    || header.getUint16(6, true) !== entry.flags
    || header.getUint16(8, true) !== entry.method
    || header.getUint16(26, true) !== entry.name.length
    || !entry.name.every((byte, index) => byte === header.getUint8(LOCAL_SIZE + index))
  ) {
    throw invalidZip();
  }
  const start = headerEnd + header.getUint16(28, true);
  const end = start + entry.compressedSize;
  if (end > limit) throw invalidZip();
  if ((entry.flags & DESCRIPTOR_FLAG) === 0) {
    if (!matchesSizes(header, 14, entry)) throw invalidZip();
    return { start, end };
  }

  // ZIP writers may place an optional signature before the data descriptor.
  const descriptor = await viewOf(archive, end, Math.min(end + 16, limit));
  if (
    descriptor.byteLength === 16
    && descriptor.getUint32(0, true) === DESCRIPTOR_SIGNATURE
    && matchesSizes(descriptor, 4, entry)
  ) {
    return { start, end };
  }
  if (descriptor.byteLength < 12 || !matchesSizes(descriptor, 0, entry)) throw invalidZip();
  return { start, end };
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ ((value & 1) === 0 ? 0 : 0xedb88320);
  }
  return value;
});

function zipStream(source: Blob): ReadableStream<Uint8Array<ArrayBuffer>> {
  let position = 0;
  return new ReadableStream({
    async pull(controller) {
      if (position >= source.size) {
        controller.close();
        return;
      }
      // Limit the amount passed into each inflate operation.
      const end = Math.min(source.size, position + 4096);
      const buffer = await source.slice(position, end).arrayBuffer();
      position = end;
      controller.enqueue(new Uint8Array(buffer));
    },
  });
}

async function readEntry(source: Blob, entry: ZipEntry): Promise<Uint8Array<ArrayBuffer>> {
  let stream = source.stream();
  if (entry.method === 8) {
    let inflate: DecompressionStream;
    try {
      inflate = new DecompressionStream("deflate-raw");
    } catch {
      throw new Error("This browser cannot decompress ZIP bundles. Open a bundle folder instead.");
    }
    stream = zipStream(source).pipeThrough(inflate);
  }
  const reader = stream.getReader();
  const bytes = new Uint8Array(entry.size);
  let length = 0;
  let crc = 0xffffffff;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > entry.size) throw invalidZip();
      bytes.set(value, length);
      length += value.length;
      for (const byte of value) {
        crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
      }
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    throw invalidZip();
  } finally {
    reader.releaseLock();
  }
  if (length !== entry.size || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) throw invalidZip();
  return bytes;
}

/** Lists the files in a portable Deifinu ZIP without extracting anything to disk. */
export async function entriesFromArchive(archive: Blob): Promise<BundleEntry[]> {
  if (archive.size > MAX_ARCHIVE_BYTES) throw new Error("The ZIP bundle exceeds 128 MiB.");
  const directory = await locateDirectory(archive);
  const records = await readDirectory(archive, directory);
  const offsets = records.map(({ offset }) => offset).sort((left, right) => left - right);
  const limits = new Map(offsets.map((offset, index) => [offset, offsets[index + 1] ?? directory.offset]));
  if (limits.size !== records.length) throw invalidZip();
  const entries: BundleEntry[] = [];
  for (const record of records) {
    const location = await locateFile(archive, record, limits.get(record.offset)!);
    if (!record.isDirectory) {
      const readBytes = () => readEntry(archive.slice(location.start, location.end), record);
      entries.push({
        path: record.path,
        byteLength: () => Promise.resolve(record.size),
        read: async () => new TextDecoder().decode(await readBytes()),
        readBytes,
      });
    }
  }
  return entries;
}
