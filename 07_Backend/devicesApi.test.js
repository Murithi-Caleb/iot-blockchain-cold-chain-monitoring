'use strict';
const { once } = require('node:events');
const { afterEach, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./server');
const { createFakeDb } = require('./blockchain/testing');

const TOKENS = {
  admin: { uid: 'ad-1', email: 'admin@example.test', role: 'system_admin' },
  operator: { uid: 'op-1', email: 'op@example.test', role: 'supply_chain_operator' },
  buyer: { uid: 'tr-1', email: 'buyer@example.test', role: 'authorized_traceability_user' },
  norole: { uid: 'no-1', email: 'none@example.test' }
};
const auth = {
  async verifyIdToken(token) {
    if (!TOKENS[token]) throw Object.assign(new Error('bad'), { code: 'auth/invalid-id-token' });
    return TOKENS[token];
  }
};
const DEVICE = { device_id: 'NODE-1', sensor_type: 'DHT22', location: 'Thika cold room' };
const BATCH = 'BATCH-1000';
const OFFLINE_AFTER_MS = 200;

let server; let app; let db; let base;

beforeEach(async () => {
  db = createFakeDb();
  db.store.set(`PRODUCE_BATCH/${BATCH}`, { batch_id: BATCH, produce_type: 'Avocado', status: 'In Transit' });
  app = createApp({ auth, db, offlineAfterMs: OFFLINE_AFTER_MS });
  server = app.listen(0);
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
  server.close();
  await once(server, 'close');
});

async function call(path, { method = 'GET', token, body, key } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(key ? { 'X-Device-Key': key } : {})
    }
  });
  const json = await response.json();
  await app.locals.settleBackgroundJobs();
  return { status: response.status, cache: response.headers.get('cache-control'), ...json };
}
const register = (token = 'admin') => call('/api/devices', { method: 'POST', token, body: DEVICE });
const send = (key, temperature = 4) => call('/api/sensor-data', {
  method: 'POST', key, body: { device_id: 'NODE-1', batch_id: BATCH, temperature, humidity: 90 }
});
const goSilent = () => new Promise((resolve) => setTimeout(resolve, OFFLINE_AFTER_MS + 50));

describe('device API', () => {
  it('lets only administrators manage devices and every role view them', async () => {
    for (const [token, status] of [[undefined, 401], ['norole', 403], ['operator', 403], ['buyer', 403]]) {
      assert.equal((await register(token ?? '')).status, status);
      assert.equal((await call('/api/devices/NODE-1', { method: 'PATCH', token, body: { location: 'X' } })).status, status);
      assert.equal((await call('/api/devices/NODE-1/key', { method: 'POST', token })).status, status);
    }
    const created = await register();
    assert.equal(created.status, 201);
    assert.equal(created.cache, 'no-store');
    assert.equal((await register()).status, 409);

    for (const token of ['admin', 'operator', 'buyer']) {
      const listed = await call('/api/devices', { token });
      assert.equal(listed.status, 200);
      assert.equal(listed.data[0].device_id, 'NODE-1');
      assert.ok(!JSON.stringify(listed).includes(created.device_key));
      assert.equal((await call('/api/device-outages', { token })).status, 200);
    }
    assert.equal((await call('/api/devices', { token: 'norole' })).status, 403);
    assert.equal((await call('/api/device-outages')).status, 401);
    assert.equal((await call('/api/device-outages?status=x', { token: 'admin' })).status, 400);
  });

  it('accepts readings with the issued key until it is replaced or the device deactivated', async () => {
    const { device_key: first } = await register();
    assert.equal((await send('wrong-key')).status, 401);
    assert.equal((await send(first)).status, 201);
    const [device] = (await call('/api/devices', { token: 'operator' })).data;
    assert.deepEqual([device.connection, device.last_batch_id], ['online', BATCH]);

    const { device_key: second } = await call('/api/devices/NODE-1/key', { method: 'POST', token: 'admin' });
    assert.equal((await send(first)).status, 401);
    assert.equal((await send(second)).status, 201);

    await call('/api/devices/NODE-1', { method: 'PATCH', token: 'admin', body: { status: 'inactive' } });
    assert.equal((await send(second)).status, 401);
  });

  it('flags an excursion whose sensor went silent, keeps it open, and recovers', async () => {
    const { device_key: key } = await register();
    await send(key, 12);
    const events = async () => (await call(`/api/batches/${BATCH}/events`, { token: 'operator' })).data;
    assert.equal((await events())[0].signal_lost, false);

    await goSilent();
    await app.locals.checkForOutages();
    const [silent] = await events();
    assert.deepEqual([silent.status, silent.signal_lost], ['open', true]);
    assert.equal((await call('/api/events?status=open', { token: 'operator' })).data[0].signal_lost, true);
    const outages = (await call('/api/device-outages?status=open', { token: 'operator' })).data;
    assert.deepEqual(outages.map((o) => [o.device_id, o.batch_id]), [['NODE-1', BATCH]]);
    const refused = await call(`/api/batches/${BATCH}/compliance`, { method: 'POST', token: 'buyer', body: { decision: 'accepted' } });
    assert.equal(refused.status, 409);

    await send(key, 4);
    await send(key, 4);
    const [recovered] = await events();
    assert.equal(recovered.status, 'resolved');
    assert.ok(!('signal_lost' in recovered));
    assert.deepEqual((await call('/api/device-outages?status=open', { token: 'operator' })).data, []);
  });
});
