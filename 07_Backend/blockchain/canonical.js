'use strict';

// Deterministic hashing of off-chain records.
//
// The same record must always produce the same fingerprint, no matter which order its
// fields were stored in. We therefore serialise to "canonical JSON" (object keys sorted,
// no whitespace) and hash it with SHA-256. Only that 32-byte hash is written on-chain.
const crypto = require('node:crypto');

// Version tag mixed into every hash and key (domain separation). If the hashing rules
// ever change, bump this so old and new fingerprints can never be confused.
const HASH_SCHEME = 'ccm-v1';

// Must match the uint8 values accepted by ColdChainRegistry.anchorRecord.
const RECORD_TYPES = Object.freeze({
  BATCH_REGISTRATION: 0,
  READINGS_DIGEST: 1,
  COLD_CHAIN_EVENT: 2, // reserved: alerts/excursions phase
  COMPLIANCE_DECISION: 3, // buyer's acceptance or rejection (certificate of compliance)
  MOVEMENT: 4 // one recorded produce movement
});

const RECORD_TYPE_NAMES = Object.freeze(
  Object.fromEntries(Object.entries(RECORD_TYPES).map(([name, code]) => [code, name]))
);

function canonicalize(value) {
  if (value === null) return 'null';

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError('Cannot canonicalize a non-finite number.');
      }
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map(canonicalize).join(',')}]`;
      }
      const members = Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`);
      return `{${members.join(',')}}`;
    }
    default:
      throw new TypeError(`Cannot canonicalize a value of type ${typeof value}.`);
  }
}

function sha256Hex(text) {
  return `0x${crypto.createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

// Fingerprint of a record payload (a 0x-prefixed 32-byte hex string = Solidity bytes32).
function hashPayload(payload) {
  return sha256Hex(`${HASH_SCHEME}|${canonicalize(payload)}`);
}

// Opaque 32-byte identifiers (record IDs, batch keys). Hashing means no business data
// such as batch IDs is readable on-chain, yet anyone holding the batch ID can
// recompute the key and look the record up.
function deriveKey(...parts) {
  return sha256Hex([HASH_SCHEME, ...parts].join('|'));
}

// Only IMMUTABLE registration fields are hashed. `status` is deliberately excluded:
// it legitimately changes during transit, and including it would make honest updates
// look like tampering.
function batchRegistrationPayload(batch) {
  return {
    batch_id: batch.batch_id,
    produce_type: batch.produce_type,
    quantity: batch.quantity,
    source_location: batch.source_location,
    registration_date: batch.registration_date
  };
}

function readingPayload(reading) {
  return {
    reading_id: reading.reading_id,
    device_id: reading.device_id,
    batch_id: reading.batch_id,
    temperature: reading.temperature,
    humidity: reading.humidity,
    recorded_at: reading.recorded_at
  };
}

// `readings` must already be in chronological (key) order. Order is part of the hash,
// so inserting, deleting, editing or reordering any reading changes the fingerprint.
function readingsDigestPayload(readings) {
  return readings.map(readingPayload);
}

// Only the facts of a RESOLVED cold-chain event are hashed. Working fields (the in-range
// streak) and human annotations (acknowledgement, notes) are excluded because they change
// legitimately after the event is anchored. `?? null` makes a missing value and an
// explicit null hash identically, since the database drops null fields.
function coldChainEventPayload(event) {
  return {
    event_id: event.event_id,
    batch_id: event.batch_id,
    event_type: event.event_type,
    metric: event.metric,
    direction: event.direction,
    severity: event.severity,
    started_at: event.started_at,
    ended_at: event.ended_at ?? null,
    threshold_min: event.threshold_min,
    threshold_max: event.threshold_max,
    unit: event.unit,
    peak_value: event.peak_value,
    peak_at: event.peak_at ?? null,
    reading_count: event.reading_count,
    device_id: event.device_id ?? null,
    start_reading_id: event.start_reading_id ?? null
  };
}

// The buyer's final decision, with the evidence fingerprints it was based on. Everything
// in the stored record is hashed. A decision never changes after it is made, so any edit
// counts as tampering.
function complianceDecisionPayload(decision) {
  return {
    decision_id: decision.decision_id,
    batch_id: decision.batch_id,
    decision: decision.decision,
    note: decision.note ?? null,
    decided_by: decision.decided_by,
    decided_uid: decision.decided_uid ?? null,
    decided_at: decision.decided_at,
    produce_type: decision.produce_type,
    profile_key: decision.profile_key,
    profile_source: decision.profile_source,
    threshold_temperature_min: decision.threshold_temperature_min,
    threshold_temperature_max: decision.threshold_temperature_max,
    threshold_humidity_min: decision.threshold_humidity_min,
    threshold_humidity_max: decision.threshold_humidity_max,
    reading_count: decision.reading_count,
    readings_digest: decision.readings_digest,
    event_count: decision.event_count,
    critical_event_count: decision.critical_event_count,
    events_digest: decision.events_digest,
    conditions_met: decision.conditions_met,
    // Added in evidence version 2; absent on older decisions so their hashes still match.
    ...(decision.evidence_version ? {
      evidence_version: decision.evidence_version,
      evidence_event_ids: decision.evidence_event_ids ?? []
    } : {})
  };
}

function movementPayload(movement) {
  return {
    movement_id: movement.movement_id,
    batch_id: movement.batch_id,
    stage: movement.stage,
    from_location: movement.from_location,
    to_location: movement.to_location,
    transport_unit: movement.transport_unit ?? null,
    note: movement.note ?? null,
    recorded_by: movement.recorded_by,
    recorded_uid: movement.recorded_uid ?? null,
    moved_at: movement.moved_at
  };
}

module.exports = {
  HASH_SCHEME,
  RECORD_TYPES,
  RECORD_TYPE_NAMES,
  batchRegistrationPayload,
  canonicalize,
  coldChainEventPayload,
  complianceDecisionPayload,
  deriveKey,
  hashPayload,
  movementPayload,
  readingsDigestPayload,
  sha256Hex
};
