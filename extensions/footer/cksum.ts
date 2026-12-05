const table = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i << 24;
  for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
  table[i] = c >>> 0;
}

/** POSIX `cksum` CRC of the UTF-8 bytes of `input` (no trailing newline), as an unsigned 32-bit integer. */
export function cksum(input: string): number {
  let crc = 0;
  const step = (byte: number) => {
    crc = ((crc << 8) ^ table[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
  };
  const bytes = new TextEncoder().encode(input);
  for (const byte of bytes) step(byte);
  // POSIX appends the byte length, least significant byte first, using only as many bytes as needed.
  for (let n = bytes.length; n > 0; n = Math.floor(n / 256)) step(n & 0xff);
  return ~crc >>> 0;
}
