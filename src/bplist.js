/** Read a binary property list, the form macOS keeps notifications in. Dates are ms since 1970; data is a Buffer. */
export function readPlist(buf) {
  if (buf.length < 40 || buf.toString('latin1', 0, 6) !== 'bplist') throw new Error('not a binary property list');
  const end = buf.length - 32;
  const [offsetSize, refSize] = [buf[end + 6], buf[end + 7]];
  const table = Number(buf.readBigUInt64BE(end + 24));
  const uint = (at, size) => (size > 6 ? Number(buf.readBigUInt64BE(at + size - 8)) : buf.readUIntBE(at, size));
  const read = (ref, depth) => {
    if (depth > 50) throw new Error('property list nested too deep');
    let at = uint(table + ref * offsetSize, offsetSize);
    const kind = buf[at] >> 4;
    let n = buf[at++] & 15;
    if (kind === 0) return n === 8 ? false : n === 9 ? true : null;
    if (kind === 1) return n === 3 ? Number(buf.readBigInt64BE(at)) : uint(at, 2 ** n);
    if (kind === 2) return n === 2 ? buf.readFloatBE(at) : buf.readDoubleBE(at);
    if (kind === 3) return (buf.readDoubleBE(at) + 978_307_200) * 1000;
    if (kind === 8) return uint(at, n + 1);
    if (n === 15) { // a longer length follows as a number of its own
      const size = 2 ** (buf[at++] & 15);
      n = uint(at, size);
      at += size;
    }
    if (kind === 4) return buf.subarray(at, at + n);
    if (kind === 5) return buf.toString('latin1', at, at + n);
    if (kind === 6) return Buffer.from(buf.subarray(at, at + n * 2)).swap16().toString('utf16le');
    const item = (i) => read(uint(at + i * refSize, refSize), depth + 1);
    if (kind === 10 || kind === 12) return Array.from({ length: n }, (_, i) => item(i));
    if (kind === 13) return Object.fromEntries(Array.from({ length: n }, (_, i) => [item(i), item(n + i)]));
    throw new Error(`unknown property list item ${kind}`);
  };
  return read(uint(end + 16, 8), 0);
}
