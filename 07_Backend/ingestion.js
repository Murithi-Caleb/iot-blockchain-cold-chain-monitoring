'use strict';

// Rules for accepting sensor uploads: which devices may send, and which values are sane.
const crypto = require('node:crypto');

const MIN_KEY_LENGTH = 16;
// Device IDs are used as Realtime Database path segments, so only safe characters are allowed.
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// Physical range of a DHT22; anything outside it is a fault or a forged reading.
const LIMITS = Object.freeze({
  temperature: Object.freeze({ min: -40, max: 80 }),
  humidity: Object.freeze({ min: 0, max: 100 })
});

// "DEVICE_A:key1,DEVICE_B:key2" -> Map(deviceId -> key)
function parseDeviceKeys(text = '') {
  const keys = new Map();
  for (const entry of text.split(',').map((part) => part.trim()).filter(Boolean)) {
    const separator = entry.indexOf(':');
    const deviceId = entry.slice(0, separator).trim();
    const key = entry.slice(separator + 1).trim();
    if (separator < 1 || !deviceId || key.length < MIN_KEY_LENGTH) {
      // The entry itself is not printed: it may contain a key.
      throw new Error(`DEVICE_API_KEYS entries must be "deviceId:key" with a key of at least ${MIN_KEY_LENGTH} characters.`);
    }
    if (!DEVICE_ID_PATTERN.test(deviceId)) {
      throw new Error('Device IDs in DEVICE_API_KEYS may contain only letters, digits, hyphens and underscores (64 at most).');
    }
    keys.set(deviceId, key);
  }
  return keys;
}

const digest = (value) => crypto.createHash('sha256').update(value).digest();

function deviceKeyMatches(keys, deviceId, presented) {
  const expected = typeof deviceId === 'string' ? keys.get(deviceId) : undefined;
  if (!expected || typeof presented !== 'string') return false;
  return crypto.timingSafeEqual(digest(expected), digest(presented));
}

// Returns an error message, or null when the reading is acceptable.
function validateReading(reading, batchIdPattern) {
  if (typeof reading.batch_id !== 'string' || !batchIdPattern.test(reading.batch_id)) {
    return 'Invalid traceability ID format.';
  }
  for (const [metric, { min, max }] of Object.entries(LIMITS)) {
    const value = reading[metric];
    if (!Number.isFinite(value)) return 'Sensor values must be numeric.';
    if (value < min || value > max) return `${metric} must be between ${min} and ${max}.`;
  }
  return null;
}

// Reading IDs are built from the time in milliseconds. Never hand out the same one twice,
// or two uploads arriving together would overwrite each other.
let lastTimestamp = 0;
function nextTimestamp() {
  lastTimestamp = Math.max(Date.now(), lastTimestamp + 1);
  return lastTimestamp;
}

module.exports = { DEVICE_ID_PATTERN, LIMITS, deviceKeyMatches, nextTimestamp, parseDeviceKeys, validateReading };
