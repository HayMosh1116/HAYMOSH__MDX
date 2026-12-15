const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const pairRoute = require('../routes/pair');
const { getActiveSessionCount } = require('../mayel/sessionLimiter');

test('pair route rejects missing, repeated and malformed phone numbers before allocating a session', async () => {
  const app = express();
  app.use('/code', pairRoute);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const before = getActiveSessionCount();
  try {
    for (const query of ['', '?number=123', '?number=1234567890&number=9999999999', '?number=abcdefghij']) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/code/${query}`);
      assert.equal(response.status, 400);
      assert.match(response.headers.get('cache-control') || '', /no-store/);
    }
    assert.equal(getActiveSessionCount(), before);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('session retrieval returns a ready token once and keeps pending sessions pollable', async () => {
  const app = express();
  app.use('/code', pairRoute);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const pendingId = 'pending-test';
  const readyId = 'ready-test';
  pairRoute.sessionExports.set(pendingId, { status: 'pending', expiresAt: Date.now() + 60_000 });
  pairRoute.sessionExports.set(readyId, { status: 'ready', sessionToken: 'HAYWHY_MDX2!fixture', expiresAt: Date.now() + 60_000 });
  try {
    const pending = await fetch(`http://127.0.0.1:${server.address().port}/code/session/${pendingId}`);
    assert.equal(pending.status, 202);
    const ready = await fetch(`http://127.0.0.1:${server.address().port}/code/session/${readyId}`);
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), { sessionToken: 'HAYWHY_MDX2!fixture' });
    const secondRead = await fetch(`http://127.0.0.1:${server.address().port}/code/session/${readyId}`);
    assert.equal(secondRead.status, 410);
  } finally {
    pairRoute.sessionExports.delete(pendingId);
    pairRoute.sessionExports.delete(readyId);
    await new Promise(resolve => server.close(resolve));
  }
});
