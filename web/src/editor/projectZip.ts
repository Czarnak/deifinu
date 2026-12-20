import { MAX_ARCHIVE_BYTES, MAX_DIRECTORY_BYTES, MAX_ENTRIES, MAX_FILE_BYTES } from "../bundle/fromArchive";
import type { BundleEntry } from "../bundle/types";
import { updateZipCrc } from "../bundle/zipCrc";
import { projectHistoryPath } from "./projectDirectory";

const utf8Names = 0x0800;
const zipVersion = 20;
const dosDate = 0x21; // 1 January 1980

/** Write an uncompressed ZIP that the local Deifinu archive reader can reopen. */
export async function createProjectZip(projectEntries: readonly BundleEntry[]): Promise<Blob> {
  // The host undo journal is local to the source directory and can exceed the
  // ZIP reader's per-file limit. Portable copies start with fresh undo history.
  const entries = projectEntries.filter(({ path }) => path.toLowerCase() !== projectHistoryPath);
  if (entries.length > MAX_ENTRIES) throw new Error("The project contains too many files for a Deifinu ZIP.");

  const contents: BlobPart[] = [];
  const directory: BlobPart[] = [];
  const encoder = new TextEncoder();
  let offset = 0;
  let directorySize = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    if (name.length > 0xffff) throw new Error(`The ZIP file name is too long: ${entry.path}.`);
    const file = entry.readBytes ? await entry.readBytes() : encoder.encode(await entry.read());
    if (file.byteLength > MAX_FILE_BYTES) throw new Error(`The file is too large for a Deifinu ZIP: ${entry.path}.`);
    const crc = (updateZipCrc(0xffffffff, file) ^ 0xffffffff) >>> 0;

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, zipVersion, true);
    local.setUint16(6, utf8Names, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, file.byteLength, true);
    local.setUint32(22, file.byteLength, true);
    local.setUint16(26, name.length, true);

    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, zipVersion, true);
    central.setUint16(6, zipVersion, true);
    central.setUint16(8, utf8Names, true);
    central.setUint16(14, dosDate, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, file.byteLength, true);
    central.setUint32(24, file.byteLength, true);
    central.setUint16(28, name.length, true);
    central.setUint32(42, offset, true);

    contents.push(local.buffer, name, file);
    directory.push(central.buffer, name);
    offset += local.byteLength + name.length + file.byteLength;
    directorySize += central.byteLength + name.length;
    if (directorySize > MAX_DIRECTORY_BYTES || offset + directorySize + 22 > MAX_ARCHIVE_BYTES) {
      throw new Error("The project exceeds the supported Deifinu ZIP size.");
    }
  }

  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...contents, ...directory, end.buffer], { type: "application/zip" });
}
