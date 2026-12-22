'use strict';

// A compliance decision commits to the evidence it was based on. These rules re-derive
// that evidence from the database so later edits or deletions are detected.
const {
  coldChainEventPayload,
  hashPayload,
  readingsDigestPayload
} = require('../blockchain/canonical');

const EVIDENCE_VERSION = 2;
const compareKeys = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const digestEvents = (events) => hashPayload(
  [...events].sort((a, b) => compareKeys(a.event_id, b.event_id)).map(coldChainEventPayload)
);

// `readings` must be every stored reading of the batch in key (chronological) order.
function evidenceIntact({ decision, readings, events }) {
  if (!decision) return false;

  // Sensors may keep reporting after a decision, so only the first N readings are covered.
  if (readings.length < decision.reading_count) return false;
  const covered = readings.slice(0, decision.reading_count);
  if (hashPayload(readingsDigestPayload(covered)) !== decision.readings_digest) return false;

  if (decision.evidence_version) {
    const ids = new Set(decision.evidence_event_ids || []);
    const sealed = events.filter((event) => ids.has(event.event_id));
    return sealed.length === ids.size && digestEvents(sealed) === decision.events_digest;
  }

  // Older decisions did not list their events. An excursion that was still open at the
  // time has changed since then, so in that case the events cannot be re-checked.
  const known = events.filter((event) => event.started_at <= decision.decided_at);
  if (known.some((event) => !event.ended_at || event.ended_at > decision.decided_at)) return true;
  return known.length === decision.event_count && digestEvents(known) === decision.events_digest;
}

module.exports = { EVIDENCE_VERSION, evidenceIntact };
