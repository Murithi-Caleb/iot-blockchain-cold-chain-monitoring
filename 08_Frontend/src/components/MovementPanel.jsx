import { useCallback, useEffect, useMemo, useState } from 'react';
import api, { getErrorMessage } from '../lib/api';
import { getSession, ROLES } from '../lib/auth';
import { formatDateTime } from '../lib/format';
import { eventLabel } from '../lib/thresholds';
import useEvents from '../lib/useEvents';
import { Panel } from './ui/Cards';
import DataTable from './ui/DataTable';
import FormField from './ui/FormField';
import { LoadingState, Notice } from './ui/Feedback';

const STAGES = ['In Storage', 'In Transit', 'Delivered'];
const EMPTY_FORM = { stage: 'In Transit', to_location: '', transport_unit: '', note: '' };

// One chronological list of everything that happened to the batch.
function buildTimeline(batch, movements, events, decision) {
  const entries = [{
    key: 'registration',
    at: batch.registration_date,
    title: 'Batch registered',
    detail: `Origin: ${batch.source_location}`
  }];
  movements.forEach((move) => entries.push({
    key: move.movement_id,
    at: move.moved_at,
    title: move.stage,
    detail: [
      `${move.from_location} to ${move.to_location}`,
      move.transport_unit && `Unit ${move.transport_unit}`,
      move.note,
      move.recorded_by && `Recorded by ${move.recorded_by}`
    ].filter(Boolean).join(' · ')
  }));
  events.forEach((event) => entries.push({
    key: event.event_id,
    at: event.started_at,
    title: eventLabel(event),
    detail: `Peak ${event.peak_value} ${event.unit} · ${event.severity} · ${event.status === 'open' ? 'ongoing' : 'resolved'}`
  }));
  if (decision) {
    entries.push({
      key: 'decision',
      at: decision.decided_at,
      title: decision.decision === 'accepted' ? 'Accepted by buyer' : 'Rejected by buyer',
      detail: decision.note || `Decided by ${decision.decided_by}`
    });
  }
  return entries.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// Movement history of one batch, with a form for operators to record the next move.
// Backend: GET/POST /api/batches/:id/movements.
export default function MovementPanel({ batch, refreshKey = 0, onRecorded }) {
  const batchId = batch.batch_id;
  const isOperator = useMemo(() => getSession()?.role === ROLES.OPERATOR, []);
  const { events } = useEvents({ batchId, intervalMs: 10000 });
  const [state, setState] = useState({ loading: true, movements: [], decision: null, error: '' });
  const [form, setForm] = useState(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');

  const load = useCallback(async () => {
    const id = encodeURIComponent(batchId);
    try {
      const [movements, compliance] = await Promise.all([
        api.get(`/api/batches/${id}/movements`),
        api.get(`/api/batches/${id}/compliance`)
      ]);
      setState({ loading: false, movements: movements.data.data, decision: compliance.data.data.decision, error: '' });
    } catch (error) {
      setState((previous) => ({ ...previous, loading: false, error: getErrorMessage(error, 'Could not load the movement history.') }));
    }
  }, [batchId]);

  useEffect(() => { load(); }, [load, refreshKey]);

  const set = (field) => (e) => setForm((previous) => ({ ...previous, [field]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setFormError('');
    try {
      await api.post(`/api/batches/${encodeURIComponent(batchId)}/movements`, form);
      setForm(EMPTY_FORM);
      await load();
      if (onRecorded) onRecorded();
    } catch (error) {
      setFormError(getErrorMessage(error, 'The movement could not be recorded.'));
    } finally {
      setBusy(false);
    }
  };

  const timeline = buildTimeline(batch, state.movements, events, state.decision);
  const canMove = isOperator && !state.decision && batch.status !== 'Delivered';

  return (
    <Panel
      title="Traceability history"
      description="Registration, movements, cold-chain excursions and the buyer's decision, oldest first."
    >
      {state.loading ? (
        <LoadingState label="Loading history…" />
      ) : (
        <div className="stack">
          {state.error && <Notice variant="warning">{state.error}</Notice>}
          <DataTable
            caption="Traceability history of this batch"
            rows={timeline}
            getRowKey={(entry) => entry.key}
            columns={[
              { key: 'at', header: 'When', className: 'nowrap', render: (entry) => formatDateTime(entry.at) },
              { key: 'what', header: 'What', render: (entry) => <span className="table__primary">{entry.title}</span> },
              { key: 'detail', header: 'Details', render: (entry) => entry.detail }
            ]}
          />
          {canMove && (
            <form onSubmit={submit} className="form-stack">
              <h3>Record a movement</h3>
              {formError && <Notice variant="danger">{formError}</Notice>}
              <div className="form-grid">
                <FormField id="move-stage" label="New status" as="select" value={form.stage} onChange={set('stage')}>
                  {STAGES.map((stage) => <option key={stage} value={stage}>{stage}</option>)}
                </FormField>
                <FormField id="move-to" label="New location" maxLength={120} value={form.to_location} onChange={set('to_location')} required />
                <FormField id="move-unit" label="Transport unit (optional)" maxLength={60} value={form.transport_unit} onChange={set('transport_unit')} />
                <FormField id="move-note" label="Note (optional)" maxLength={280} value={form.note} onChange={set('note')} />
              </div>
              <div className="form-actions">
                <button type="submit" className="btn btn--primary" disabled={busy}>
                  {busy ? 'Recording…' : 'Record movement'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}
    </Panel>
  );
}
