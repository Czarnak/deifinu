const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ ((value & 1) === 0 ? 0 : 0xedb88320);
  }
  return value;
});

export function updateZipCrc(crc: number, bytes: Uint8Array): number {
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]!;
  }
  return crc;
}
