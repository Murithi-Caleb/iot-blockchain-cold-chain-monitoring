'use strict';

// Sensor devices: registration, upload keys, connection status and outages.
//
// Firebase Realtime Database layout (all written by this backend only):
//   IOT_DEVICE/{deviceId}                  registration details and the HASH of the upload key
//   DEVICE_STATUS/{deviceId}               last contact, kept apart so uploads never rewrite
//                                          (or race with) an administrator's edits
//   DEVICE_OUTAGE/{deviceId}/{outageId}    one record per period of silence
//
// Devices listed only in DEVICE_API_KEYS (.env) may still upload and are monitored too. Once
// a device is registered, only its registration counts and its .env key is ignored, so
// deactivating it really does lock it out.

const crypto = require('node:crypto');
const { ServiceError } = require('../serviceError');
const { DEVICE_ID_PATTERN, deviceKeyMatches } = require('../ingestion');

const DEFAULT_OFFLINE_AFTER_MS = 60_000;
const MIN_OFFLINE_AFTER_SECONDS = 10;
const DEVICE_STATUSES = Object.freeze(['active', 'inactive']);
const OUTAGE_STATUS_FILTERS = Object.freeze(['all', 'open', 'resolved']);
const MAX_OUTAGES_LISTED = 200;
const TEXT_LIMITS = Object.freeze({ sensor_type: 60, location: 120, unit: 60 });
const REQUIRED_TEXT = Object.freeze(['sensor_type', 'location']);

const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');
// Keys are 192 random bits, so a plain SHA-256 is enough (nothing guessable to slow down).
const newKey = () => crypto.randomBytes(24).toString('hex');

// DEVICE_OFFLINE_AFTER_SECONDS -> milliseconds.
function parseOfflineAfter(text) {
  if (text === undefined || text === '') return DEFAULT_OFFLINE_AFTER_MS;
  const seconds = Number(text);
  if (!Number.isFinite(seconds) || seconds < MIN_OFFLINE_AFTER_SECONDS) {
    throw new Error(`DEVICE_OFFLINE_AFTER_SECONDS must be a number of at least ${MIN_OFFLINE_AFTER_SECONDS}.`);
  }
  return seconds * 1000;
}

function isCalendarDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

// Reads the editable fields present in `body`. With `partial`, missing fields are left alone.
// An empty optional field comes back as null, which removes it.
function readDetails(body, { partial }) {
  const details = {};
  for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
    if (partial && body[field] === undefined) continue;
    const value = body[field] ?? '';
    if (typeof value !== 'string') throw new ServiceError('INVALID_INPUT', `${field} must be text.`);
    const text = value.trim();
    if (!text && REQUIRED_TEXT.includes(field)) throw new ServiceError('INVALID_INPUT', `${field} is required.`);
    if (text.length > limit) throw new ServiceError('INVALID_INPUT', `${field} must be at most ${limit} characters.`);
    details[field] = text || null;
  }
  if (!partial || body.installed_on !== undefined) {
    const value = body.installed_on || null;
    if (value !== null && (typeof value !== 'string' || !isCalendarDate(value))) {
      throw new ServiceError('INVALID_INPUT', 'installed_on must be a date in the form YYYY-MM-DD.');
    }
    details.installed_on = value;
  }
  return details;
}

function createDeviceService({
  db,
  envKeys = new Map(),
  offlineAfterMs = DEFAULT_OFFLINE_AFTER_MS,
  now = () => Date.now()
}) {
  if (!db) throw new Error('createDeviceService requires a database.');

  // While the backend is down no device can reach it. Silence is therefore only counted from
  // when the backend started, or every restart would report outages.
  const monitoringSince = now();

  // One queue per device, so an upload and the outage check cannot interleave.
  const queues = new Map();
  function withDeviceLock(deviceId, task) {
    const previous = queues.get(deviceId) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => {});
    queues.set(deviceId, tail);
    tail.then(() => {
      if (queues.get(deviceId) === tail) queues.delete(deviceId);
    });
    return run;
  }

  const readValue = async (path) => (await db.ref(path).once('value')).val();
  const isoNow = () => new Date(now()).toISOString();
  const actorName = (actor) => actor?.email || actor?.uid || 'unknown';

  function connectionOf(status) {
    const lastSeen = Date.parse(status?.last_seen_at);
    if (!Number.isFinite(lastSeen)) return 'never_connected';
    return now() - lastSeen > offlineAfterMs ? 'offline' : 'online';
  }

  // What the API may show. The key hash never leaves this module.
  function publicDevice(deviceId, record, status) {
    return {
      device_id: deviceId,
      registered: Boolean(record),
      status: record ? record.status : 'active',
      sensor_type: record?.sensor_type || null,
      location: record?.location || null,
      unit: record?.unit || null,
      installed_on: record?.installed_on || null,
      registered_at: record?.registered_at || null,
      registered_by: record?.registered_by || null,
      connection: connectionOf(status),
      last_seen_at: status?.last_seen_at || null,
      last_batch_id: status?.last_batch_id || null
    };
  }

  // ---- Registration -------------------------------------------------------

  async function list() {
    const records = (await readValue('IOT_DEVICE')) || {};
    const statuses = (await readValue('DEVICE_STATUS')) || {};
    const ids = [...new Set([...Object.keys(records), ...envKeys.keys()])].sort();
    return ids.map((id) => publicDevice(id, records[id], statuses[id]));
  }

  // Returns the device and its upload key. The key cannot be read again afterwards.
  async function register(body, actor) {
    const deviceId = typeof body.device_id === 'string' ? body.device_id.trim() : '';
    if (!DEVICE_ID_PATTERN.test(deviceId)) {
      throw new ServiceError('INVALID_INPUT', 'device_id must be 1 to 64 letters, digits, hyphens or underscores.');
    }
    const details = readDetails(body, { partial: false });

    return withDeviceLock(deviceId, async () => {
      if (await readValue(`IOT_DEVICE/${deviceId}`)) {
        throw new ServiceError('DEVICE_EXISTS', 'A device with that ID is already registered.');
      }
      const key = newKey();
      const record = {
        device_id: deviceId,
        ...details,
        status: 'active',
        api_key_hash: hashKey(key),
        registered_at: isoNow(),
        registered_by: actorName(actor)
      };
      await db.ref(`IOT_DEVICE/${deviceId}`).set(record);
      return { device: publicDevice(deviceId, record, await readValue(`DEVICE_STATUS/${deviceId}`)), key };
    });
  }

  function change(deviceId, actor, edit) {
    return withDeviceLock(deviceId, async () => {
      const record = await readValue(`IOT_DEVICE/${deviceId}`);
      if (!record) throw new ServiceError('DEVICE_NOT_FOUND', 'No registered device has that ID.');
      const updated = { ...record, ...edit, updated_at: isoNow(), updated_by: actorName(actor) };
      await db.ref(`IOT_DEVICE/${deviceId}`).set(updated);
      return publicDevice(deviceId, updated, await readValue(`DEVICE_STATUS/${deviceId}`));
    });
  }

  async function update(deviceId, body, actor) {
    const edit = readDetails(body, { partial: true });
    if (body.status !== undefined) {
      if (!DEVICE_STATUSES.includes(body.status)) {
        throw new ServiceError('INVALID_INPUT', `status must be one of: ${DEVICE_STATUSES.join(', ')}.`);
      }
      edit.status = body.status;
    }
    if (Object.keys(edit).length === 0) throw new ServiceError('INVALID_INPUT', 'Nothing to update.');
    return change(deviceId, actor, edit);
  }

  // Replaces the upload key; the old one stops working immediately.
  async function rotateKey(deviceId, actor) {
    const key = newKey();
    return { device: await change(deviceId, actor, { api_key_hash: hashKey(key) }), key };
  }

  async function authenticate(deviceId, presented) {
    if (typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId) || typeof presented !== 'string') return false;
    const record = await readValue(`IOT_DEVICE/${deviceId}`);
    if (!record) return deviceKeyMatches(envKeys, deviceId, presented);
    if (record.status !== 'active' || typeof record.api_key_hash !== 'string') return false;
    const expected = Buffer.from(record.api_key_hash, 'hex');
    const actual = Buffer.from(hashKey(presented), 'hex');
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }

  // ---- Connection status and outages --------------------------------------

  async function closeOutage(deviceId, status, endedAt, reason) {
    const path = `DEVICE_OUTAGE/${deviceId}/${status.open_outage_id}`;
    const outage = await readValue(path);
    if (outage) await db.ref(path).set({ ...outage, status: 'resolved', ended_at: endedAt, end_reason: reason });
  }

  // Called for every stored reading.
  function recordContact(deviceId, batchId, seenAt) {
    return withDeviceLock(deviceId, async () => {
      const status = await readValue(`DEVICE_STATUS/${deviceId}`);
      if (status?.open_outage_id) await closeOutage(deviceId, status, seenAt, 'reconnected');
      await db.ref(`DEVICE_STATUS/${deviceId}`).set({
        device_id: deviceId,
        last_seen_at: seenAt,
        last_batch_id: batchId
      });
    });
  }

  // Why silence from this device no longer matters, or null when it does.
  async function monitoringEnded(deviceId, batchId) {
    const record = await readValue(`IOT_DEVICE/${deviceId}`);
    if (record ? record.status !== 'active' : !envKeys.has(deviceId)) return 'device_deactivated';
    const batch = await readValue(`PRODUCE_BATCH/${batchId}`);
    if (!batch || batch.status === 'Delivered' || await readValue(`COMPLIANCE_DECISION/${batchId}`)) return 'batch_finished';
    return null;
  }

  function checkDevice(deviceId) {
    return withDeviceLock(deviceId, async () => {
      const status = await readValue(`DEVICE_STATUS/${deviceId}`);
      const lastSeen = Date.parse(status?.last_seen_at);
      if (!Number.isFinite(lastSeen)) return null;

      if (status.open_outage_id) {
        const reason = await monitoringEnded(deviceId, status.last_batch_id);
        if (reason) {
          await closeOutage(deviceId, status, isoNow(), reason);
          await db.ref(`DEVICE_STATUS/${deviceId}`).set({ ...status, open_outage_id: null });
        }
        return null;
      }

      if (now() - Math.max(lastSeen, monitoringSince) <= offlineAfterMs) return null;
      if (await monitoringEnded(deviceId, status.last_batch_id)) return null;

      const outage = {
        // Built from the last contact, so repeating an interrupted check cannot duplicate it.
        outage_id: `OUTAGE-${lastSeen}`,
        device_id: deviceId,
        batch_id: status.last_batch_id,
        status: 'open',
        started_at: status.last_seen_at,
        detected_at: isoNow()
      };
      await db.ref(`DEVICE_OUTAGE/${deviceId}/${outage.outage_id}`).set(outage);
      await db.ref(`DEVICE_STATUS/${deviceId}`).set({ ...status, open_outage_id: outage.outage_id });
      console.warn('Sensor device offline:', { device_id: deviceId, batch_id: outage.batch_id, last_seen_at: outage.started_at });
      return outage;
    });
  }

  // Checks every device that has ever reported; returns the outages found this time. One
  // device's failure does not stop the others from being checked.
  async function checkForOutages() {
    const ids = Object.keys((await readValue('DEVICE_STATUS')) || {});
    const results = await Promise.allSettled(ids.map(checkDevice));
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('Device check failed:', result.reason?.code || result.reason?.name || 'unknown error');
      }
    }
    return results.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
  }

  async function listOutages({ status = 'all' } = {}) {
    if (!OUTAGE_STATUS_FILTERS.includes(status)) {
      throw new ServiceError('INVALID_INPUT', `status must be one of: ${OUTAGE_STATUS_FILTERS.join(', ')}.`);
    }
    return Object.values((await readValue('DEVICE_OUTAGE')) || {})
      .flatMap((perDevice) => Object.values(perDevice))
      .filter((outage) => status === 'all' || outage.status === status)
      .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))
      .slice(0, MAX_OUTAGES_LISTED);
  }

  return { authenticate, checkForOutages, list, listOutages, recordContact, register, rotateKey, update };
}

module.exports = { DEFAULT_OFFLINE_AFTER_MS, createDeviceService, parseOfflineAfter };
