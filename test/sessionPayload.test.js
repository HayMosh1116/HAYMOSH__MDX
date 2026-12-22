const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { SESSION_PREFIX, serializeSessionDirectory } = require('../mayel/sessionPayload');

function readZipEntries(zip) {
  const entries = [];
  let offset = 0;
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8);
    const compressedSize = zip.readUInt32LE(offset + 18);
    const nameLength = zip.readUInt16LE(offset + 26);
    const extraLength = zip.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLength + extraLength;
    const name = zip.subarray(nameStart, nameStart + nameLength).toString('utf8');
    const compressed = zip.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? zlib.inflateRawSync(compressed) : Buffer.from(compressed);
    entries.push([name, data]);
    offset = dataStart + compressedSize;
  }
  return entries;
}

test('serializes every credential and Signal key into a compact ZIP token', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'haywhy-session-'));
  try {
    await fs.mkdir(path.join(root, 'keys'), { mode: 0o700 });
    await fs.writeFile(path.join(root, 'creds.json'), JSON.stringify({ registered: true }));
    await fs.writeFile(path.join(root, 'keys', 'app-state-sync-key-1.json'), JSON.stringify({ keyData: 'fixture' }));
    const token = await serializeSessionDirectory(root);
    assert.ok(token.startsWith(SESSION_PREFIX));
    const zip = Buffer.from(token.slice(SESSION_PREFIX.length), 'base64');
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    const entries = readZipEntries(zip);
    assert.deepEqual(entries.map(([name]) => name).sort(), ['creds.json', 'keys/app-state-sync-key-1.json']);
    assert.equal(JSON.parse(entries.find(([name]) => name === 'creds.json')[1]).registered, true);
    assert.equal(JSON.parse(entries.find(([name]) => name.includes('app-state'))[1]).keyData, 'fixture');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('rejects incomplete auth directories, invalid JSON and symbolic links', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'haywhy-session-'));
  try {
    await assert.rejects(serializeSessionDirectory(root), /missing creds\.json/);
    await fs.writeFile(path.join(root, 'creds.json'), JSON.stringify({ registered: false }));
    await assert.rejects(serializeSessionDirectory(root), /missing Signal\/app-state key files/);
    await fs.writeFile(path.join(root, 'broken.json'), '{');
    await assert.rejects(serializeSessionDirectory(root), /not valid JSON/);
    await fs.rm(path.join(root, 'broken.json'));
    await fs.writeFile(path.join(root, 'source.json'), '{}');
    await fs.symlink(path.join(root, 'source.json'), path.join(root, 'linked.json'));
    await assert.rejects(serializeSessionDirectory(root), /symbolic links/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
