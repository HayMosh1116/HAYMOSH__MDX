const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { SESSION_PREFIX, serializeSessionDirectory } = require('../mayel/sessionPayload');

test('serializes every credential and Signal key as a compact ZIP session token', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'haywhy-session-'));
  try {
    await fs.mkdir(path.join(root, 'keys'), { mode: 0o700 });
    await fs.writeFile(path.join(root, 'creds.json'), JSON.stringify({ registered: true, me: { id: '123@s.whatsapp.net' } }));
    await fs.writeFile(path.join(root, 'keys', 'app-state-sync-key-1.json'), JSON.stringify({ keyData: 'fixture' }));
    const token = await serializeSessionDirectory(root);
    assert.ok(token.startsWith(SESSION_PREFIX));
    const zip = Buffer.from(token.slice(SESSION_PREFIX.length), 'base64');
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    const decoded = new AdmZip(zip);
    const entries = decoded.getEntries().filter(entry => !entry.isDirectory);
    assert.deepEqual(entries.map(entry => entry.entryName).sort(), ['creds.json', 'keys/app-state-sync-key-1.json']);
    assert.equal(JSON.parse(decoded.readAsText('creds.json')).registered, true);
    assert.equal(JSON.parse(decoded.readAsText('keys/app-state-sync-key-1.json')).keyData, 'fixture');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('rejects an incomplete auth directory, invalid JSON and symbolic links', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'haywhy-session-'));
  try {
    await assert.rejects(serializeSessionDirectory(root), /missing creds\\.json/);
    await fs.writeFile(path.join(root, 'creds.json'), JSON.stringify({ registered: false }));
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
