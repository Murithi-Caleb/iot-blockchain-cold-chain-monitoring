'use strict';
const { beforeEach, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createFakeDb } = require('../blockchain/testing');
const { createDeviceService, parseOfflineAfter } = require('./service');

const ENV_KEY = 'env-device-key-0123456789';
const ADMIN = { uid: 'admin-1', email: 'admin@example.test' };
const DETAILS = { device_id: 'NODE-1', sensor_type: 'DHT22', location: 'Thika cold room' };
const BATCH = 'BATCH-1000';
const START = Date.parse('2026-12-01T08:00:00.000Z');

let db; let clock; let devices;
const create = () => createDeviceService({
  db, envKeys: new Map([['ENV-1', ENV_KEY]]), offlineAfterMs: 60_000, now: () => clock
});
const iso = () => new Date(clock).toISOString();
const wait = (seconds) => { clock += seconds * 1000; };
const contact = (id = 'NODE-1', batch = BATCH) => devices.recordContact(id, batch, iso());
const find = async (id) => (await devices.list()).find((device) => device.device_id === id);

beforeEach(() => {
  db = createFakeDb();
  db.store.set(`PRODUCE_BATCH/${BATCH}`, { batch_id: BATCH, status: 'In Transit' });
  clock = START;
  devices = create();
});

describe('device registration', () => {
  it('stores the details and only a hash of the key', async () => {
    const { device, key } = await devices.register({ ...DETAILS, unit: 'Truck 4', installed_on: '2026-11-20' }, ADMIN);
    assert.equal(device.registered, true);
    assert.equal(device.connection, 'never_connected');
    assert.equal(device.installed_on, '2026-11-20');
    assert.ok(key.length >= 32);
    assert.ok(!JSON.stringify([...db.store]).includes(key), 'the raw key must not be stored');
    assert.ok(!JSON.stringify(await devices.list()).includes('hash'), 'the hash must not be exposed');
  });

  it('refuses duplicates, unsafe IDs and bad details', async () => {
    const rejects = (body, code) => assert.rejects(devices.register(body, ADMIN), { code });
    await devices.register(DETAILS, ADMIN);
    await rejects(DETAILS, 'DEVICE_EXISTS');
    for (const device_id of ['', 'a/b', 'a.b', '../x', 'x'.repeat(65), 7]) await rejects({ ...DETAILS, device_id }, 'INVALID_INPUT');
    await rejects({ ...DETAILS, device_id: 'N2', location: ' ' }, 'INVALID_INPUT');
    await rejects({ ...DETAILS, device_id: 'N2', installed_on: '2026-02-30' }, 'INVALID_INPUT');
    assert.equal((await devices.list()).length, 2); // NODE-1 and the .env device
  });

  it('accepts only the current key of an active device', async () => {
    const { key } = await devices.register(DETAILS, ADMIN);
    assert.equal(await devices.authenticate('NODE-1', key), true);
    assert.equal(await devices.authenticate('NODE-1', 'wrong'), false);
    assert.equal(await devices.authenticate('NODE-1', undefined), false);

    const rotated = await devices.rotateKey('NODE-1', ADMIN);
    assert.equal(await devices.authenticate('NODE-1', key), false);
    assert.equal(await devices.authenticate('NODE-1', rotated.key), true);

    await devices.update('NODE-1', { status: 'inactive' }, ADMIN);
    assert.equal(await devices.authenticate('NODE-1', rotated.key), false);
  });

  it('lets registration override a .env key, so deactivation locks the device out', async () => {
    assert.equal(await devices.authenticate('ENV-1', ENV_KEY), true);
    await devices.register({ ...DETAILS, device_id: 'ENV-1' }, ADMIN);
    assert.equal(await devices.authenticate('ENV-1', ENV_KEY), false);
  });

  it('updates only the fields given', async () => {
    await devices.register({ ...DETAILS, unit: 'Truck 4' }, ADMIN);
    const updated = await devices.update('NODE-1', { location: 'JKIA' }, ADMIN);
    assert.deepEqual([updated.location, updated.unit, updated.sensor_type], ['JKIA', 'Truck 4', 'DHT22']);
    await assert.rejects(devices.update('NODE-1', {}, ADMIN), { code: 'INVALID_INPUT' });
    await assert.rejects(devices.update('NODE-1', { status: 'broken' }, ADMIN), { code: 'INVALID_INPUT' });
    await assert.rejects(devices.update('NOPE', { location: 'X' }, ADMIN), { code: 'DEVICE_NOT_FOUND' });
  });
});

describe('offline detection', () => {
  beforeEach(async () => { await devices.register(DETAILS, ADMIN); });

  it('reports online, then offline once the limit is passed', async () => {
    await contact();
    wait(60);
    assert.equal((await find('NODE-1')).connection, 'online');
    assert.deepEqual(await devices.checkForOutages(), []);
    wait(1);
    assert.equal((await find('NODE-1')).connection, 'offline');
  });

  it('records one outage per silence and closes it on reconnection', async () => {
    await contact();
    const silentFrom = iso();
    wait(61);
    assert.equal((await devices.checkForOutages()).length, 1);
    wait(30);
    assert.equal((await devices.checkForOutages()).length, 0);
    const [open] = await devices.listOutages({ status: 'open' });
    assert.deepEqual([open.device_id, open.batch_id, open.started_at], ['NODE-1', BATCH, silentFrom]);

    await contact();
    assert.deepEqual(await devices.listOutages({ status: 'open' }), []);
    const [closed] = await devices.listOutages({ status: 'resolved' });
    assert.deepEqual([closed.ended_at, closed.end_reason], [iso(), 'reconnected']);

    wait(61);
    await devices.checkForOutages();
    assert.equal((await devices.listOutages()).length, 2);
  });

  it('monitors .env devices too, and ignores devices that never connected', async () => {
    await contact('ENV-1');
    wait(61);
    assert.deepEqual((await devices.checkForOutages()).map((o) => o.device_id), ['ENV-1']);
  });

  it('does not blame devices for time the backend was down', async () => {
    await contact();
    wait(3600);
    devices = create();
    assert.deepEqual(await devices.checkForOutages(), []);
    wait(61);
    assert.equal((await devices.checkForOutages()).length, 1);
  });

  it('stays quiet for finished batches and deactivated devices', async () => {
    await contact();
    db.store.set(`PRODUCE_BATCH/${BATCH}`, { batch_id: BATCH, status: 'Delivered' });
    wait(61);
    assert.deepEqual(await devices.checkForOutages(), []);

    db.store.set(`PRODUCE_BATCH/${BATCH}`, { batch_id: BATCH, status: 'In Transit' });
    db.store.set(`COMPLIANCE_DECISION/${BATCH}`, { decision: 'rejected' });
    assert.deepEqual(await devices.checkForOutages(), []);

    db.store.delete(`COMPLIANCE_DECISION/${BATCH}`);
    assert.equal((await devices.checkForOutages()).length, 1);
    await devices.update('NODE-1', { status: 'inactive' }, ADMIN);
    await devices.checkForOutages();
    assert.equal((await devices.listOutages())[0].end_reason, 'device_deactivated');
  });

  it('validates its settings', () => {
    assert.equal(parseOfflineAfter(undefined), 60_000);
    assert.equal(parseOfflineAfter('30'), 30_000);
    assert.throws(() => parseOfflineAfter('5'));
    assert.throws(() => parseOfflineAfter('soon'));
  });
});
