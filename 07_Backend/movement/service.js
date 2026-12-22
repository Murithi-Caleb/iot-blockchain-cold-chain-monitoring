'use strict';

// Produce movement: where a batch has been and where it is now.
//
//   PRODUCE_MOVEMENT/{batchId}/{movementId}   one record per move, never edited
//
// The batch's `status` follows its latest movement. Each movement is anchored on the
// blockchain like other records.

const { ServiceError } = require('../serviceError');

const STAGES = Object.freeze(['In Storage', 'In Transit', 'Delivered']);
const LIMITS = Object.freeze({ to_location: 120, transport_unit: 60, note: 280 });

function cleanText(body, field, required) {
  const value = body[field];
  if (value !== undefined && value !== null && typeof value !== 'string') {
    throw new ServiceError('INVALID_INPUT', `${field} must be text.`);
  }
  const text = (value || '').trim();
  if (required && !text) throw new ServiceError('INVALID_INPUT', `${field} is required.`);
  if (text.length > LIMITS[field]) {
    throw new ServiceError('INVALID_INPUT', `${field} must be at most ${LIMITS[field]} characters.`);
  }
  return text;
}

function createMovementService({ db, now = () => Date.now() }) {
  if (!db) throw new Error('createMovementService requires a database.');

  // One queue per batch, so two moves recorded together cannot both start from the same place.
  const queues = new Map();
  function withBatchLock(batchId, task) {
    const previous = queues.get(batchId) || Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => {});
    queues.set(batchId, tail);
    tail.then(() => {
      if (queues.get(batchId) === tail) queues.delete(batchId);
    });
    return run;
  }

  const readValue = async (path) => (await db.ref(path).once('value')).val();

  async function readBatch(batchId) {
    const batch = await readValue(`PRODUCE_BATCH/${batchId}`);
    if (!batch) throw new ServiceError('BATCH_NOT_FOUND', 'No batch found for that traceability ID.');
    return batch;
  }

  // Oldest first.
  async function readMovements(batchId) {
    return Object.values((await readValue(`PRODUCE_MOVEMENT/${batchId}`)) || {})
      .sort((a, b) => String(a.movement_id).localeCompare(String(b.movement_id)));
  }

  async function list(batchId) {
    await readBatch(batchId);
    return readMovements(batchId);
  }

  let lastTimestamp = 0;

  async function record(batchId, actor, body = {}) {
    if (!STAGES.includes(body.stage)) {
      throw new ServiceError('INVALID_INPUT', `stage must be one of: ${STAGES.join(', ')}.`);
    }
    const toLocation = cleanText(body, 'to_location', true);
    const transportUnit = cleanText(body, 'transport_unit', false);
    const note = cleanText(body, 'note', false);

    return withBatchLock(batchId, async () => {
      const batch = await readBatch(batchId);
      if (await readValue(`COMPLIANCE_DECISION/${batchId}`)) {
        throw new ServiceError('DECISION_EXISTS', 'The buyer has made a decision, so this batch can no longer be moved.');
      }
      const history = await readMovements(batchId);
      const previous = history[history.length - 1];
      if (previous?.stage === 'Delivered') {
        throw new ServiceError('BATCH_DELIVERED', 'This batch has already been delivered.');
      }

      lastTimestamp = Math.max(now(), lastTimestamp + 1);
      const movement = {
        movement_id: `MOVE-${lastTimestamp}`,
        batch_id: batchId,
        stage: body.stage,
        from_location: previous ? previous.to_location : batch.source_location,
        to_location: toLocation,
        ...(transportUnit ? { transport_unit: transportUnit } : {}),
        ...(note ? { note } : {}),
        recorded_by: actor.email || actor.uid || 'unknown',
        recorded_uid: actor.uid || null,
        moved_at: new Date(lastTimestamp).toISOString()
      };
      await db.ref(`PRODUCE_MOVEMENT/${batchId}/${movement.movement_id}`).set(movement);
      await db.ref(`PRODUCE_BATCH/${batchId}`).set({ ...batch, status: movement.stage });
      return movement;
    });
  }

  return { list, record };
}

module.exports = { STAGES, createMovementService };
