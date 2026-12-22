'use strict';
// Tamper scenarios, sensor upload rules and produce movement.
const { once } = require('node:events');
const { afterEach, beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./server');
const { createFakeDb, createFakeLedger } = require('./blockchain/testing');
const { parseDeviceKeys } = require('./ingestion');

const KEY = 'test-device-key-0123456789';
const TOKENS = {
  operator: { uid: 'op-1', email: 'op@example.test', role: 'supply_chain_operator' },
  buyer: { uid: 'tr-1', email: 'buyer@example.test', role: 'authorized_traceability_user' }
};
const auth = {
  async verifyIdToken(token) {
    if (!TOKENS[token]) throw Object.assign(new Error('bad'), { code: 'auth/invalid-id-token' });
    return TOKENS[token];
  }
};

let server; let app; let db; let ledger; let base;

beforeEach(async () => {
  db = createFakeDb();
  ledger = createFakeLedger();
  app = createApp({ auth, db, ledger, deviceKeys: new Map([['NODE-1', KEY]]) });
  server = app.listen(0);
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
  server.close();
  await once(server, 'close');
});

async function call(path, { token, body, key } = {}) {
  const response = await fetch(`${base}${path}`, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(key ? { 'X-Device-Key': key } : {})
    }
  });
  const json = await response.json();
  await app.locals.settleBackgroundJobs();
  return { status: response.status, ...json };
}

const newBatch = async () => (await call('/api/batches', {
  token: 'operator', body: { produce_type: 'Avocado', quantity: 5, source_location: "Murang'a" }
})).traceability_id;

const send = (batchId, temperature, humidity = 90, extra = {}) => call('/api/sensor-data', {
  key: KEY, body: { device_id: 'NODE-1', batch_id: batchId, temperature, humidity }, ...extra
});
const decide = (batchId) => call(`/api/batches/${batchId}/compliance`, { token: 'buyer', body: { decision: 'accepted' } });
const verify = async (batchId) => (await call(`/api/batches/${batchId}/verification`, { token: 'buyer' })).data;
const keysUnder = (prefix) => [...db.store.keys()].filter((key) => key.startsWith(prefix)).sort();

describe('readings behind a certificate', () => {
  async function certified() {
    const id = await newBatch();
    await send(id, 4);
    await send(id, 5);
    assert.equal((await decide(id)).status, 201);
    assert.equal((await verify(id)).overall, 'verified');
    return id;
  }

  it('detects an edited reading', async () => {
    const id = await certified();
    const [first] = keysUnder(`ENVIRONMENTAL_READING/${id}/`);
    db.store.set(first, { ...db.store.get(first), temperature: 40 });
    const result = await verify(id);
    assert.equal(result.overall, 'tampered');
    assert.match(result.records.find((r) => r.record_type === 'COMPLIANCE_DECISION').error, /readings/i);
  });

  it('detects a deleted reading', async () => {
    const id = await certified();
    db.store.delete(keysUnder(`ENVIRONMENTAL_READING/${id}/`)[0]);
    assert.equal((await verify(id)).overall, 'tampered');
  });

  it('stays verified when the sensor keeps reporting afterwards', async () => {
    const id = await certified();
    await send(id, 4);
    await send(id, 30);
    assert.equal((await verify(id)).overall, 'verified');
  });
});

describe('erased or disguised records', () => {
  async function batchWithExcursion() {
    const id = await newBatch();
    await send(id, 20);
    await send(id, 4);
    await send(id, 4);
    const [eventPath] = keysUnder(`COLD_CHAIN_EVENT/${id}/`);
    const eventId = eventPath.split('/').pop();
    return { id, eventPath, recordPath: `BLOCKCHAIN_RECORD/${id}/event-${eventId}` };
  }

  it('detects an excursion deleted together with its index row', async () => {
    const { id, eventPath, recordPath } = await batchWithExcursion();
    assert.equal((await verify(id)).overall, 'verified');
    db.store.delete(eventPath);
    db.store.delete(recordPath);
    const result = await verify(id);
    assert.equal(result.overall, 'tampered');
    assert.ok(result.records.some((r) => r.verification === 'missing_from_database'));
  });

  it('still compares a record whose status was changed to hide an edit', async () => {
    const { id, eventPath, recordPath } = await batchWithExcursion();
    db.store.set(eventPath, { ...db.store.get(eventPath), peak_value: 6.5 });
    db.store.set(recordPath, { ...db.store.get(recordPath), status: 'failed' });
    assert.equal((await verify(id)).overall, 'tampered');
  });

  it('does not report "verified" when the chain cannot be listed', async () => {
    const id = await newBatch();
    ledger.listBatchRecordIds = async () => { throw new Error('rpc down'); };
    assert.equal((await verify(id)).overall, 'unavailable');
  });
});

describe('sensor uploads', () => {
  it('requires the right key for the device', async () => {
    const id = await newBatch();
    assert.equal((await send(id, 4, 90, { key: undefined })).status, 401);
    assert.equal((await send(id, 4, 90, { key: 'wrong-key-wrong-key' })).status, 401);
    const other = await call('/api/sensor-data', { key: KEY, body: { device_id: 'NODE-2', batch_id: id, temperature: 4, humidity: 90 } });
    assert.equal(other.status, 401);
    assert.deepEqual(keysUnder('ENVIRONMENTAL_READING/'), []);
  });

  it('rejects impossible values and malformed batch IDs', async () => {
    const id = await newBatch();
    assert.equal((await send(id, -9999)).status, 400);
    assert.equal((await send(id, 4, 500)).status, 400);
    assert.equal((await send('not/a/batch', 4)).status, 400);
    assert.deepEqual(keysUnder('ENVIRONMENTAL_READING/'), []);
  });

  it('keeps every reading that arrives at the same moment', async () => {
    const id = await newBatch();
    await Promise.all([send(id, 3), send(id, 4), send(id, 5)]);
    assert.equal(keysUnder(`ENVIRONMENTAL_READING/${id}/`).length, 3);
  });

  it('refuses weak or malformed key configuration', () => {
    assert.throws(() => parseDeviceKeys('NODE-1:short'));
    assert.throws(() => parseDeviceKeys('no-separator-at-all-here'));
    assert.equal(parseDeviceKeys(` NODE-1:${KEY} , `).get('NODE-1'), KEY);
  });
});

describe('produce movement', () => {
  const move = (id, stage, to, token = 'operator') => call(`/api/batches/${id}/movements`, {
    token, body: { stage, to_location: to }
  });

  it('records a chain of locations, updates the status and anchors each step', async () => {
    const id = await newBatch();
    assert.equal((await move(id, 'In Storage', 'Thika cold room')).status, 201);
    assert.equal((await move(id, 'In Transit', 'JKIA')).status, 201);

    const history = (await call(`/api/batches/${id}/movements`, { token: 'buyer' })).data;
    assert.deepEqual(history.map((m) => [m.from_location, m.to_location]), [["Murang'a", 'Thika cold room'], ['Thika cold room', 'JKIA']]);
    assert.equal((await call(`/api/batches/${id}`, { token: 'buyer' })).data.status, 'In Transit');

    const result = await verify(id);
    assert.equal(result.overall, 'verified');
    assert.equal(result.records.filter((r) => r.record_type === 'MOVEMENT').length, 2);
  });

  it('detects an edited movement', async () => {
    const id = await newBatch();
    await move(id, 'In Transit', 'JKIA');
    const [path] = keysUnder(`PRODUCE_MOVEMENT/${id}/`);
    db.store.set(path, { ...db.store.get(path), to_location: 'Somewhere else' });
    assert.equal((await verify(id)).overall, 'tampered');
  });

  it('allows only operators to record, with valid input', async () => {
    const id = await newBatch();
    assert.equal((await move(id, 'In Transit', 'JKIA', 'buyer')).status, 403);
    assert.equal((await move(id, 'Teleported', 'JKIA')).status, 400);
    assert.equal((await move(id, 'In Transit', '  ')).status, 400);
    assert.equal((await move('BATCH-1', 'In Transit', 'JKIA')).status, 404);
  });

  it('stops after delivery or a buyer decision', async () => {
    const delivered = await newBatch();
    await move(delivered, 'Delivered', 'Rotterdam');
    assert.equal((await move(delivered, 'In Transit', 'Elsewhere')).status, 409);

    const decided = await newBatch();
    await send(decided, 4);
    await decide(decided);
    assert.equal((await move(decided, 'In Transit', 'JKIA')).status, 409);
  });
});
