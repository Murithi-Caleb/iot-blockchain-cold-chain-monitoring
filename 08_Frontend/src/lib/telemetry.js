import { useEffect, useState } from 'react';
import api, { getErrorMessage } from './api';
import { formatTime } from './format';

// ---------------------------------------------------------------------------
// Telemetry data layer.
//
// Every chart/stat on the traceability screen consumes points of this shape:
//   { timestamp: <ms since epoch>, time: '<label>', temperature: <°C>, humidity: <%> }
// They come from GET /api/batches/:id/readings.
// ---------------------------------------------------------------------------

// Shown until the batch's own threshold profile has loaded.
export const DEFAULT_THRESHOLDS = Object.freeze({
  temperature: { min: 2, max: 6, unit: '°C' },
  humidity: { min: 85, max: 95, unit: '%' }
});

// 'within' | 'above' | 'below'
export function evaluateValue(value, range) {
  if (value > range.max) return 'above';
  if (value < range.min) return 'below';
  return 'within';
}

export function isExcursion(point, thresholds = DEFAULT_THRESHOLDS) {
  return evaluateValue(point.temperature, thresholds.temperature) !== 'within'
    || evaluateValue(point.humidity, thresholds.humidity) !== 'within';
}

function makePoint(timestamp, temperature, humidity) {
  return { timestamp, time: formatTime(timestamp), temperature, humidity };
}

// Real, recorded readings for a batch, polled periodically.
export function useRecordedReadings(batchId, { intervalMs = 10000, limit = 60 } = {}) {
  const [state, setState] = useState({ readings: [], loading: Boolean(batchId), error: '', deviceId: null });

  useEffect(() => {
    if (!batchId) {
      setState({ readings: [], loading: false, error: '', deviceId: null });
      return undefined;
    }

    let cancelled = false;

    async function load(isInitial) {
      if (isInitial) {
        setState({ readings: [], loading: true, error: '', deviceId: null });
      }
      try {
        const response = await api.get(`/api/batches/${encodeURIComponent(batchId)}/readings`, {
          params: { limit }
        });
        if (cancelled) return;
        const rows = response.data.data || [];
        setState({
          readings: rows.map((row) =>
            makePoint(Date.parse(row.recorded_at), Number(row.temperature), Number(row.humidity))),
          loading: false,
          error: '',
          deviceId: rows.length > 0 ? rows[rows.length - 1].device_id : null
        });
      } catch (err) {
        if (cancelled) return;
        setState((previous) => ({
          ...previous,
          loading: false,
          error: getErrorMessage(err, 'Could not load environmental readings.')
        }));
      }
    }

    load(true);
    const timer = setInterval(() => load(false), intervalMs);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [batchId, intervalMs, limit]);

  return state;
}
