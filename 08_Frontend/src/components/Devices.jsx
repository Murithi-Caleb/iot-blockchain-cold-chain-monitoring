import { useState } from 'react';
import { Link } from 'react-router-dom';
import api, { getErrorMessage } from '../lib/api';
import { formatDateTime } from '../lib/format';
import { Panel } from './ui/Cards';
import StatusBadge from './ui/StatusBadge';
import DataTable from './ui/DataTable';
import FormField from './ui/FormField';
import ConfirmDialog from './ui/ConfirmDialog';
import { EmptyState, LoadingState, Notice } from './ui/Feedback';

const CONNECTION = {
  online: ['ok', 'Online'],
  offline: ['danger', 'Offline'],
  never_connected: ['neutral', 'Never connected']
};

function ConnectionBadge({ device }) {
  if (device.status !== 'active') return <StatusBadge variant="neutral">Deactivated</StatusBadge>;
  const [variant, label] = CONNECTION[device.connection] || ['neutral', device.connection];
  return <StatusBadge variant={variant}>{label}</StatusBadge>;
}

const EMPTY_FORM = { device_id: '', sensor_type: '', location: '', unit: '', installed_on: '' };
const formFrom = (device) => Object.fromEntries(
  Object.keys(EMPTY_FORM).map((field) => [field, device[field] || ''])
);

// Administrator's device register. `source` is the result of useDevices(), owned by the
// dashboard so the overview card and this table agree.
export default function DeviceManagement({ source }) {
  const { devices, loading, error, reload } = source;
  const [feedback, setFeedback] = useState(null);
  const [issued, setIssued] = useState(null); // { deviceId, key }: shown until dismissed, never stored
  const [form, setForm] = useState(null); // { device } to edit, { device: null, initial } to register
  const [pending, setPending] = useState(null); // { type: 'key' | 'status', device }
  const [busy, setBusy] = useState(false);

  const confirmPending = async () => {
    const { type, device } = pending;
    const path = `/api/devices/${encodeURIComponent(device.device_id)}`;
    setBusy(true);
    setFeedback(null);
    try {
      if (type === 'key') {
        const response = await api.post(`${path}/key`);
        setIssued({ deviceId: device.device_id, key: response.data.device_key });
      } else {
        const status = device.status === 'active' ? 'inactive' : 'active';
        await api.patch(path, { status });
        setFeedback({ variant: 'success', text: `${device.device_id} was ${status === 'active' ? 'activated' : 'deactivated'}.` });
      }
      await reload();
    } catch (err) {
      setFeedback({ variant: 'danger', text: getErrorMessage(err, 'The change could not be applied.') });
    } finally {
      setBusy(false);
      setPending(null);
    }
  };

  const columns = [
    {
      key: 'device',
      header: 'Device',
      render: (d) => (
        <>
          <div className="mono table__primary">{d.device_id}</div>
          <div className="table__secondary">{d.registered ? d.sensor_type : 'Not registered (key in the server’s .env)'}</div>
        </>
      )
    },
    {
      key: 'location',
      header: 'Location',
      render: (d) => (
        <>
          {d.location || '—'}
          {d.unit ? <div className="table__secondary">{d.unit}</div> : null}
        </>
      )
    },
    { key: 'connection', header: 'Status', render: (d) => <ConnectionBadge device={d} /> },
    {
      key: 'seen',
      header: 'Last contact',
      className: 'nowrap',
      render: (d) => (
        <>
          {formatDateTime(d.last_seen_at)}
          {d.last_batch_id ? <div className="table__secondary mono">{d.last_batch_id}</div> : null}
        </>
      )
    },
    { key: 'installed', header: 'Installed', className: 'nowrap', render: (d) => d.installed_on || '—' },
    {
      key: 'actions',
      header: <span className="visually-hidden">Actions</span>,
      render: (d) => (
        <div className="table__actions">
          {d.registered ? (
            <>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setForm({ device: d, initial: formFrom(d) })}>Edit</button>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setPending({ type: 'key', device: d })}>New key</button>
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setPending({ type: 'status', device: d })}>
                {d.status === 'active' ? 'Deactivate' : 'Activate'}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setForm({ device: null, initial: { ...EMPTY_FORM, device_id: d.device_id } })}
            >
              Register
            </button>
          )}
        </div>
      )
    }
  ];

  return (
    <div className="stack">
      {issued && (
        <Notice variant="warning" title={`Upload key for ${issued.deviceId}`} onDismiss={() => setIssued(null)}>
          <p>Copy it now into <code>DEVICE_KEY</code> in the device&apos;s <code>secrets.h</code>. It cannot be shown again.</p>
          <p><code>{issued.key}</code></p>
        </Notice>
      )}
      {feedback && <Notice variant={feedback.variant} onDismiss={() => setFeedback(null)}>{feedback.text}</Notice>}

      {form && (
        <DeviceForm
          key={form.device?.device_id || `new-${form.initial.device_id}`}
          device={form.device}
          initial={form.initial}
          onCancel={() => setForm(null)}
          onSaved={async (device, key) => {
            setForm(null);
            if (key) setIssued({ deviceId: device.device_id, key });
            setFeedback({ variant: 'success', text: `${device.device_id} was ${key ? 'registered' : 'updated'}.` });
            await reload();
          }}
        />
      )}

      <Panel
        title="Devices"
        flush
        actions={(
          <button type="button" className="btn btn--primary btn--sm" onClick={() => setForm({ device: null, initial: EMPTY_FORM })}>
            Register device
          </button>
        )}
      >
        {loading ? (
          <LoadingState label="Loading devices…" />
        ) : error && devices.length === 0 ? (
          <EmptyState
            title="Devices could not be loaded"
            action={<button type="button" className="btn btn--secondary" onClick={reload}>Try again</button>}
          >
            {error}
          </EmptyState>
        ) : (
          <DataTable
            caption="Sensor devices"
            columns={columns}
            rows={devices}
            getRowKey={(d) => d.device_id}
            emptyMessage="No devices yet. Register one to get its upload key."
          />
        )}
      </Panel>

      <ConfirmDialog
        open={Boolean(pending)}
        title={pending?.type === 'key' ? 'Replace the upload key?'
          : pending?.device.status === 'active' ? 'Deactivate this device?' : 'Activate this device?'}
        confirmLabel={pending?.type === 'key' ? 'Replace key' : pending?.device.status === 'active' ? 'Deactivate' : 'Activate'}
        danger={pending?.type === 'key' || pending?.device.status === 'active'}
        busy={busy}
        onConfirm={confirmPending}
        onCancel={() => setPending(null)}
      >
        <p>
          <strong className="mono">{pending?.device.device_id}</strong>{' '}
          {pending?.type === 'key' ? 'cannot upload until the new key is put on the device.'
            : pending?.device.status === 'active' ? 'will no longer be able to upload readings.'
              : 'will be able to upload readings again with its current key.'}
        </p>
      </ConfirmDialog>
    </div>
  );
}

function DeviceForm({ device, initial, onCancel, onSaved }) {
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const set = (field) => (e) => setForm((current) => ({ ...current, [field]: e.target.value }));

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const { device_id: deviceId, ...details } = form;
      const response = device
        ? await api.patch(`/api/devices/${encodeURIComponent(deviceId)}`, details)
        : await api.post('/api/devices', { ...details, device_id: deviceId.trim() });
      await onSaved(response.data.data, response.data.device_key);
    } catch (err) {
      setError(getErrorMessage(err, 'The device could not be saved.'));
      setSaving(false);
    }
  };

  return (
    <Panel
      title={device ? `Edit ${device.device_id}` : 'Register a device'}
      description={device ? undefined : 'A new upload key is issued. If the device already has a key in the server’s .env, that key stops working.'}
    >
      <form onSubmit={submit} className="form-stack">
        {error && <Notice variant="danger">{error}</Notice>}
        <div className="form-grid">
          <FormField
            id="device-id"
            label="Device ID"
            placeholder="ESP8266_NODE_01"
            hint={device ? 'The ID cannot be changed.' : 'Must match DEVICE_ID in the firmware. Letters, digits, - and _ only.'}
            pattern="[A-Za-z0-9_\-]{1,64}"
            maxLength={64}
            autoComplete="off"
            value={form.device_id}
            onChange={set('device_id')}
            disabled={Boolean(device)}
            required
          />
          <FormField id="device-sensor" label="Sensor type" placeholder="DHT22" maxLength={60} value={form.sensor_type} onChange={set('sensor_type')} required />
          <FormField id="device-location" label="Monitoring location" placeholder="Thika cold room" maxLength={120} value={form.location} onChange={set('location')} required />
          <FormField id="device-unit" label="Storage or transport unit" placeholder="Truck KDA 123A" maxLength={60} value={form.unit} onChange={set('unit')} />
          <FormField id="device-installed" label="Installed on" type="date" value={form.installed_on} onChange={set('installed_on')} />
        </div>
        <div className="form-actions">
          <button type="submit" className="btn btn--primary" disabled={saving}>
            {saving ? 'Saving…' : device ? 'Save changes' : 'Register device'}
          </button>
          <button type="button" className="btn btn--secondary" onClick={onCancel} disabled={saving}>Cancel</button>
        </div>
      </form>
    </Panel>
  );
}

// Warning listing sensors that stopped reporting; renders nothing when all is well.
export function OfflineSensorsNotice({ outages, showBatch = false }) {
  if (outages.length === 0) return null;
  return (
    <Notice
      variant="danger"
      title={outages.length === 1 ? 'A sensor has stopped reporting' : `${outages.length} sensors have stopped reporting`}
    >
      {outages.map((outage) => (
        <div key={`${outage.device_id}/${outage.outage_id}`}>
          <span className="mono">{outage.device_id}</span>
          {showBatch && <> for <Link className="mono" to={`/trace/${encodeURIComponent(outage.batch_id)}`}>{outage.batch_id}</Link></>}
          : no readings since {formatDateTime(outage.started_at)}. Current conditions are unknown.
        </div>
      ))}
    </Notice>
  );
}
