// Unpacks package archives in memory, so nothing of an unchecked package is written where a tool could run it.
import zlib from 'node:zlib';

const cut = (buffer) => {
  const end = buffer.indexOf(0);
  return buffer.subarray(0, end < 0 ? buffer.length : end).toString('utf8');
};

/** Files of a .tar.gz (npm packages, crates, Python source packages) as path → content, without the top folder. */
export function readTarGz(data) {
  const tar = zlib.gunzipSync(data);
  const files = new Map();
  let longName = null;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header[0] === 0) break;
    const size = parseInt(cut(header.subarray(124, 136)).trim() || '0', 8);
    const type = String.fromCharCode(header[156]);
    const content = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') longName = cut(content);
    else if (type === 'x') longName = /\d+ path=(.*)\n/.exec(content.toString('utf8'))?.[1] ?? longName;
    else if (type === '0' || type === '\0') {
      const prefix = header.subarray(257, 262).toString() === 'ustar' ? cut(header.subarray(345, 500)) : '';
      const name = longName ?? (prefix ? `${prefix}/${cut(header.subarray(0, 100))}` : cut(header.subarray(0, 100)));
      files.set(name.replace(/^\.\//, '').split('/').slice(1).join('/'), content);
      longName = null;
    }
  }
  return files;
}

/** Files of a .zip (Python wheels) as path → content. */
export function readZip(data) {
  const files = new Map();
  let end = data.length - 22;
  while (end >= 0 && data.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip file');
  let offset = data.readUInt32LE(end + 16);
  for (let left = data.readUInt16LE(end + 10); left > 0; left--) {
    if (data.readUInt32LE(offset) !== 0x02014b50) break;
    const method = data.readUInt16LE(offset + 10);
    const packed = data.readUInt32LE(offset + 20);
    const nameLength = data.readUInt16LE(offset + 28);
    const name = data.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const local = data.readUInt32LE(offset + 42);
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const content = data.subarray(start, start + packed);
    if (!name.endsWith('/')) files.set(name, method === 8 ? zlib.inflateRawSync(content) : content);
    offset += 46 + nameLength + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
  }
  return files;
}
