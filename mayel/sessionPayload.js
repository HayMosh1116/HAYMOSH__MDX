const fs = require('fs').promises;
const path = require('path');
const zlib = require('zlib');

const SESSION_PREFIX = 'HAYWHY_MDX2!';
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let value = i;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  CRC_TABLE[i] = value >>> 0;
}
function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}
function createZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.path, 'utf8');
    const data = file.data;
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100600 * 0x10000) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, end]);
}

async function collectFiles(root, current = root, files = []) {
  const entries = await fs.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    const absolutePath = path.join(current, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Auth state must not contain symbolic links');
    if (entry.isDirectory()) {
      await collectFiles(root, absolutePath, files);
      continue;
    }
    if (!entry.isFile()) continue;
    const relativePath = path.relative(root, absolutePath).split(path.sep).join('/');
    if (!/^[A-Za-z0-9._/-]+\.json$/.test(relativePath) ||
        relativePath.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error(`Unexpected file in auth state: ${relativePath}`);
    }
    const data = await fs.readFile(absolutePath);
    if (data.length > MAX_FILE_BYTES) throw new Error('Auth-state file exceeds the allowed size');
    try { JSON.parse(data.toString('utf8')); }
    catch (_) { throw new Error(`Auth-state file is not valid JSON: ${relativePath}`); }
    files.push({ path: relativePath, data });
    if (files.length > MAX_FILES) throw new Error('Auth state contains too many files');
  }
  return files;
}

async function serializeSessionDirectory(authDirectory) {
  const files = await collectFiles(path.resolve(authDirectory));
  const creds = files.find(file => file.path === 'creds.json');
  if (!creds) throw new Error('Auth state is missing creds.json');
  if (files.length < 2) {
    throw new Error('Auth state is missing Signal/app-state key files');
  }
  const totalBytes = files.reduce((sum, file) => sum + file.data.length, 0);
  if (totalBytes > MAX_TOTAL_BYTES) throw new Error('Auth state exceeds the allowed size');
  const credsValue = JSON.parse(creds.data.toString('utf8'));
  if (!credsValue || typeof credsValue !== 'object' || Array.isArray(credsValue)) {
    throw new Error('Auth credentials are invalid');
  }
  const compressed = createZip(files);
  if (compressed.length > MAX_ARCHIVE_BYTES) throw new Error('Compressed auth state exceeds the allowed size');
  return SESSION_PREFIX + compressed.toString('base64');
}

module.exports = { SESSION_PREFIX, serializeSessionDirectory, createZip };
