import { useCallback, useEffect, useRef, useState } from 'react';
import api, { getErrorMessage } from './api';

// Loads a list and keeps it fresh. Errors keep the last known rows on screen.
function usePolledList(path, params, intervalMs, fallback) {
  const [state, setState] = useState({ rows: [], loading: true, error: '' });
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const request = ++latest.current;
    try {
      const response = await api.get(path, { params });
      if (request === latest.current) setState({ rows: response.data.data || [], loading: false, error: '' });
    } catch (error) {
      if (request === latest.current) {
        setState((previous) => ({ ...previous, loading: false, error: getErrorMessage(error, fallback) }));
      }
    }
  }, [path, params, fallback]);

  useEffect(() => {
    reload();
    const timer = setInterval(reload, intervalMs);
    return () => clearInterval(timer);
  }, [reload, intervalMs]);

  return { ...state, reload };
}

const OPEN = { status: 'open' };

// Registered devices and their connection state (GET /api/devices).
export function useDevices() {
  const { rows, ...rest } = usePolledList('/api/devices', undefined, 10000, 'Could not load devices.');
  return { devices: rows, ...rest };
}

// Devices that have stopped reporting (GET /api/device-outages?status=open).
export function useOpenOutages() {
  const { rows, ...rest } = usePolledList('/api/device-outages', OPEN, 10000, 'Could not load sensor status.');
  return { outages: rows, ...rest };
}
