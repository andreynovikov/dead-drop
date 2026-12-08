/**
 * Proof-of-work arithmetic shared by the server (which checks solutions) and the browser (which
 * finds them). Each side hashes with its own SHA-256; only the counting must agree.
 */

/** The number of leading zero bits of `bytes`, read as one big-endian number. */
export function leadingZeroBits(bytes: Uint8Array): number {
  let count = 0;
  for (const byte of bytes) {
    if (byte !== 0) return count + Math.clz32(byte) - 24;
    count += 8;
  }
  return count;
}
