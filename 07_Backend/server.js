require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createAdminRouter, createAuthMiddleware, requireSystemAdmin } = require('./adminRouter');
const { initializeFirebase } = require('./firebase');
const { createLedgerFromEnv } = require('./blockchain/ledger');
const {
  LEDGER_DISABLED_VERIFICATION,
  createBlockchainService
} = require('./blockchain/service');
const { ServiceError, statusForServiceError } = require('./serviceError');
const { createColdChainService } = require('./coldchain/service');
const { createColdChainRouter } = require('./coldchain/routes');
const { createComplianceService } = require('./compliance/service');
const { createComplianceRouter } = require('./compliance/routes');
const { createMovementService } = require('./movement/service');
const { createMovementRouter } = require('./movement/routes');
const { DEFAULT_OFFLINE_AFTER_MS, createDeviceService, parseOfflineAfter } = require('./devices/service');
const { createDeviceRouter } = require('./devices/routes');
const {
  nextTimestamp,
  parseDeviceKeys,
  validateReading
} = require('./ingestion');

// `ledger` is optional. When it is null/omitted the blockchain features are switched
// off and every other endpoint behaves exactly as before.
// `deviceKeys` maps the IDs of unregistered devices (from .env) to their secret keys.
// `offlineAfterMs` is how long a device may stay silent before it counts as offline.
function createApp({ auth, db, ledger = null, deviceKeys = new Map(), offlineAfterMs = DEFAULT_OFFLINE_AFTER_MS }) {
  if (!auth || !db) {
    throw new Error('Firebase Auth and Realtime Database instances are required.');
  }

  const blockchain = ledger ? createBlockchainService({ db, ledger }) : null;
  const coldChain = createColdChainService({ db, signalLostAfterMs: offlineAfterMs });
  const devices = createDeviceService({ db, envKeys: deviceKeys, offlineAfterMs });
  const compliance = createComplianceService({ db, blockchain });
  const movement = createMovementService({ db });

  // Anchoring waits for a blockchain transaction to be mined, which can take several
  // seconds. It runs in the background so API responses stay fast; progress is stored
  // on the record (pending -> confirmed/failed) and shown by the verification endpoint.
  const backgroundJobs = new Set();
  const runInBackground = (promise) => {
    const job = promise
      .catch((error) => {
        console.error('Background job failed:', error.code || error.name || 'unknown error');
      })
      .finally(() => backgroundJobs.delete(job));
    backgroundJobs.add(job);
  };
  // Lets tests (and graceful shutdown) wait for in-flight anchoring to finish.
  const settleBackgroundJobs = async () => {
    while (backgroundJobs.size > 0) {
      await Promise.all([...backgroundJobs]);
    }
  };

  const app = express();
  app.use(cors());
  app.use(express.json());
  // Security middleware for Supply Chain Operators
  const requireOperator = (req, res, next) => {
    if (!req.authUser) return res.status(401).json({ error: 'Unauthorized' });

    if (req.authUser.role === 'supply_chain_operator' || req.authUser.supply_chain_operator) {
      return next();
    }
    return res.status(403).json({ error: 'Forbidden: Requires Supply Chain Operator privileges.' });
  };

  // Compliance decisions (certificate of compliance / rejection) belong to the buyer side:
  // only the authorized traceability role may make them. Operators cannot certify their
  // own batches and administrators manage accounts, not decisions.
  const requireTraceabilityUser = (req, res, next) => {
    if (!req.authUser) return res.status(401).json({ error: 'Unauthorized' });

    if (req.authUser.role === 'authorized_traceability_user' || req.authUser.authorized_traceability_user === true) {
      return next();
    }
    return res.status(403).json({ error: 'Forbidden: Requires Authorized Traceability User privileges.' });
  };

  // Read-only batch access: any provisioned application role may view batches.
  // Writing a batch stays operator-only (requireOperator above).
  const requireBatchViewer = (req, res, next) => {
    if (!req.authUser) return res.status(401).json({ error: 'Unauthorized' });

    const viewerRoles = ['system_admin', 'supply_chain_operator', 'authorized_traceability_user'];
    if (viewerRoles.some((role) => req.authUser.role === role || req.authUser[role] === true)) {
      return next();
    }
    return res.status(403).json({ error: 'Forbidden: No application role assigned.' });
  };

  // Batch IDs are generated server-side as BATCH-<timestamp>; reject anything else
  // before it is used as a Realtime Database path segment.
  const BATCH_ID_PATTERN = /^BATCH-\d{1,20}$/;
  const MAX_TEXT_LENGTH = 120;
  const MAX_LISTED_BATCHES = 200;
  const DEFAULT_READINGS = 50;
  const MAX_READINGS = 500;

  const isShortText = (value) => typeof value === 'string'
    && value.trim().length > 0 && value.length <= MAX_TEXT_LENGTH;

  app.get('/api/auth/me', createAuthMiddleware(auth), (req, res) => {
    res.json({
      data: {
        uid: req.authUser.uid,
        email: req.authUser.email || null,
        display_name: req.authUser.name || null,
        role: req.authUser.role || null
      }
    });
  });

  app.use('/api/admin', createAdminRouter(auth));

  app.post('/api/batches', createAuthMiddleware(auth), requireOperator, async (req, res) => {
    try {
      const { produce_type, quantity, source_location } = req.body;

      if (!isShortText(produce_type) || !isShortText(source_location) || !(Number(quantity) > 0)
        || !Number.isFinite(Number(quantity))) {
        return res.status(400).json({ error: 'Missing or invalid batch details.' });
      }

      // Unique even when two batches are registered in the same millisecond.
      const batch_id = `BATCH-${nextTimestamp()}`;
      const registration_date = new Date().toISOString();
      const batchData = {
        batch_id,
        produce_type,
        quantity,
        source_location,
        registration_date,
        status: 'Registered'
      };

      await db.ref(`PRODUCE_BATCH/${batch_id}`).set(batchData);

      // Anchor the registration fingerprint on the blockchain without delaying the
      // response. A ledger failure never fails the registration itself; the operator
      // can retry from POST /api/batches/:batchId/anchor.
      if (blockchain) {
        runInBackground(blockchain.anchorBatchRegistration(batch_id));
      }

      return res.status(201).json({
        message: 'Produce batch registered successfully.',
        traceability_id: batch_id,
        data: batchData
      });
    } catch (error) {
      console.error('Error registering batch:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // List registered batches, newest first (capped). Read-only.
  app.get('/api/batches', createAuthMiddleware(auth), requireBatchViewer, async (req, res) => {
    try {
      const snapshot = await db.ref('PRODUCE_BATCH').once('value');
      const batches = Object.values(snapshot.val() || {})
        .sort((a, b) => String(b.registration_date).localeCompare(String(a.registration_date)))
        .slice(0, MAX_LISTED_BATCHES);

      return res.json({ data: batches });
    } catch (error) {
      console.error('Error listing batches:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Look up a single batch by its traceability ID. Read-only.
  app.get('/api/batches/:batchId', createAuthMiddleware(auth), requireBatchViewer, async (req, res) => {
    try {
      const { batchId } = req.params;
      if (!BATCH_ID_PATTERN.test(batchId)) {
        return res.status(400).json({ error: 'Invalid traceability ID format.' });
      }

      const snapshot = await db.ref(`PRODUCE_BATCH/${batchId}`).once('value');
      const batch = snapshot.val();
      if (!batch) {
        return res.status(404).json({ error: 'No batch found for that traceability ID.' });
      }

      return res.json({ data: batch });
    } catch (error) {
      console.error('Error reading batch:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Most recent environmental readings for a batch (oldest to newest). Read-only.
  app.get('/api/batches/:batchId/readings', createAuthMiddleware(auth), requireBatchViewer, async (req, res) => {
    try {
      const { batchId } = req.params;
      if (!BATCH_ID_PATTERN.test(batchId)) {
        return res.status(400).json({ error: 'Invalid traceability ID format.' });
      }

      const requested = Number.parseInt(req.query.limit, 10);
      const limit = Number.isInteger(requested) && requested > 0
        ? Math.min(requested, MAX_READINGS)
        : DEFAULT_READINGS;

      // Reading keys are READING-<epoch ms>, so key order is chronological.
      const snapshot = await db
        .ref(`ENVIRONMENTAL_READING/${batchId}`)
        .orderByKey()
        .limitToLast(limit)
        .once('value');
      const readings = Object.values(snapshot.val() || {})
        .sort((a, b) => String(a.recorded_at).localeCompare(String(b.recorded_at)));

      return res.json({ data: readings });
    } catch (error) {
      console.error('Error reading environmental readings:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  // --- Cold-chain monitoring: thresholds, events and alerts -------------------
  app.use('/api', createColdChainRouter({
    authMiddleware: createAuthMiddleware(auth),
    requireOperator,
    requireBatchViewer,
    requireSystemAdmin,
    coldChain
  }));

  // --- Sensor devices: registration, connection status and outages -------------
  app.use('/api', createDeviceRouter({
    authMiddleware: createAuthMiddleware(auth),
    requireBatchViewer,
    requireSystemAdmin,
    devices
  }));

  // --- Buyer compliance decisions ---------------------------------------------
  // A stored decision is anchored on the blockchain in the background (when enabled).
  app.use('/api', createComplianceRouter({
    authMiddleware: createAuthMiddleware(auth),
    requireBatchViewer,
    requireTraceabilityUser,
    compliance,
    onDecided: (record) => {
      if (blockchain) runInBackground(blockchain.anchorDecision(record.batch_id));
    }
  }));

  // --- Produce movement ------------------------------------------------------
  app.use('/api', createMovementRouter({
    authMiddleware: createAuthMiddleware(auth),
    requireOperator,
    requireBatchViewer,
    movement,
    onRecorded: (record) => {
      if (blockchain) runInBackground(blockchain.anchorMovement(record.batch_id, record.movement_id));
    }
  }));

  // --- Blockchain integrity endpoints ---------------------------------------
  // Only SHA-256 fingerprints are written on-chain; batch details and sensor readings
  // stay in the database and are re-hashed when verifying.

  const requireValidBatchId = (req, res, next) => {
    if (!BATCH_ID_PATTERN.test(req.params.batchId)) {
      return res.status(400).json({ error: 'Invalid traceability ID format.' });
    }
    return next();
  };

  const requireLedger = (req, res, next) => {
    if (!blockchain) {
      return res.status(503).json({ error: 'Blockchain ledger is not configured on this server.' });
    }
    return next();
  };

  const sendServiceError = (res, error) => {
    if (error instanceof ServiceError) {
      return res.status(statusForServiceError(error)).json({ error: error.message });
    }
    console.error('Blockchain request failed:', error.code || error.name || 'unknown error');
    return res.status(500).json({ error: 'Internal server error' });
  };

  // (Re)try anchoring the batch registration fingerprint. Safe to call repeatedly:
  // an already-confirmed record is never changed.
  app.post('/api/batches/:batchId/anchor', createAuthMiddleware(auth), requireOperator,
    requireValidBatchId, requireLedger, async (req, res) => {
      try {
        const job = await blockchain.startBatchRegistration(req.params.batchId);
        runInBackground(job.done);
        return res.status(202).json({
          message: 'Anchoring started.',
          data: { record_key: job.recordKey }
        });
      } catch (error) {
        return sendServiceError(res, error);
      }
    });

  // Anchor one fingerprint covering the batch's recorded sensor readings so far.
  app.post('/api/batches/:batchId/readings-digest', createAuthMiddleware(auth), requireOperator,
    requireValidBatchId, requireLedger, async (req, res) => {
      try {
        const job = await blockchain.startReadingsDigest(req.params.batchId);
        runInBackground(job.done);
        return res.status(202).json({
          message: 'Anchoring started.',
          data: { record_key: job.recordKey, reading_count: job.readingCount }
        });
      } catch (error) {
        return sendServiceError(res, error);
      }
    });

  // Anchor every RESOLVED cold-chain event of the batch that is not confirmed yet (this also
  // retries failed ones). Events are anchored automatically when they resolve; this is for
  // retries and for events that resolved while the ledger was switched off.
  app.post('/api/batches/:batchId/events/anchor', createAuthMiddleware(auth), requireOperator,
    requireValidBatchId, requireLedger, async (req, res) => {
      try {
        const job = await blockchain.startEventsAnchoring(req.params.batchId);
        runInBackground(job.done);
        return res.status(202).json({
          message: 'Anchoring started.',
          data: { event_count: job.eventCount }
        });
      } catch (error) {
        return sendServiceError(res, error);
      }
    });

  // Anchor (or retry) every recorded movement of the batch.
  app.post('/api/batches/:batchId/movements/anchor', createAuthMiddleware(auth), requireOperator,
    requireValidBatchId, requireLedger, async (req, res) => {
      try {
        const job = await blockchain.startMovementsAnchoring(req.params.batchId);
        runInBackground(job.done);
        return res.status(202).json({ message: 'Anchoring started.', data: { movement_count: job.movementCount } });
      } catch (error) {
        return sendServiceError(res, error);
      }
    });

  // Retry anchoring a stored compliance decision (the buyer who decided can retry it).
  app.post('/api/batches/:batchId/compliance/anchor', createAuthMiddleware(auth), requireTraceabilityUser,
    requireValidBatchId, requireLedger, async (req, res) => {
      try {
        const job = await blockchain.startDecisionAnchor(req.params.batchId);
        runInBackground(job.done);
        return res.status(202).json({ message: 'Anchoring started.', data: { record_key: job.recordKey } });
      } catch (error) {
        return sendServiceError(res, error);
      }
    });

  // Recompute fingerprints from the database and compare them with the chain.
  app.get('/api/batches/:batchId/verification', createAuthMiddleware(auth), requireBatchViewer,
    requireValidBatchId, async (req, res) => {
      try {
        const { batchId } = req.params;
        const snapshot = await db.ref(`PRODUCE_BATCH/${batchId}`).once('value');
        if (!snapshot.val()) {
          return res.status(404).json({ error: 'No batch found for that traceability ID.' });
        }

        const data = blockchain
          ? await blockchain.verifyBatch(batchId)
          : LEDGER_DISABLED_VERIFICATION;
        return res.json({ data });
      } catch (error) {
        return sendServiceError(res, error);
      }
    });

  app.post('/api/sensor-data', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const { device_id, batch_id, temperature, humidity } = body;

      if (!(await devices.authenticate(device_id, req.get('x-device-key')))) {
        console.warn('Rejected a sensor upload with a missing or wrong device key.');
        return res.status(401).json({ error: 'Unknown device or wrong device key.' });
      }

      const invalid = validateReading({ batch_id, temperature, humidity }, BATCH_ID_PATTERN);
      if (invalid) return res.status(400).json({ error: invalid });

      const batch = await db.ref(`PRODUCE_BATCH/${batch_id}`).once('value');
      if (!batch.val()) {
        return res.status(404).json({ error: 'No batch found for that traceability ID.' });
      }

      const timestamp = nextTimestamp();
      const reading_id = `READING-${timestamp}`;
      const recorded_at = new Date(timestamp).toISOString();
      const sensorData = {
        reading_id,
        device_id,
        batch_id,
        temperature,
        humidity,
        recorded_at
      };

      await db.ref(`ENVIRONMENTAL_READING/${batch_id}/${reading_id}`).set(sensorData);

      runInBackground(devices.recordContact(device_id, batch_id, recorded_at));

      // Check the reading against the batch's threshold profile and open, update or
      // resolve cold-chain events. This runs after the reading is safely stored and in the
      // background, so a monitoring problem can never reject or slow down a sensor upload.
      // Events that just resolved are then anchored on the blockchain (if enabled).
      runInBackground(
        coldChain.evaluateReading(sensorData).then(async (result) => {
          if (!blockchain) return;
          for (const event of result.resolved) {
            await blockchain.anchorEvent(event.batch_id, event.event_id);
          }
        })
      );

      return res.status(201).json({
        message: 'Sensor data recorded successfully.',
        data: sensorData
      });
    } catch (error) {
      console.error('Error saving sensor data:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }

    if (error.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body must contain valid JSON.' });
    }

    const statusByCode = {
      'auth/email-already-exists': 409,
      'auth/invalid-display-name': 400,
      'auth/invalid-email': 400,
      'auth/invalid-password': 400,
      'auth/uid-already-exists': 409,
      'auth/user-not-found': 404,
      'auth/uid-not-found': 404
    };
    const status = statusByCode[error.code] || 500;
    console.error('API request failed:', error.code || error.name || 'unknown error');

    return res.status(status).json({
      error: status === 500 ? 'Internal server error.' : 'The requested user operation could not be completed.'
    });
  });

  app.locals.settleBackgroundJobs = settleBackgroundJobs;
  app.locals.checkForOutages = devices.checkForOutages;

  return app;
}

if (require.main === module) {
  try {
    const { auth, db } = initializeFirebase();
    const ledger = createLedgerFromEnv();
    console.log(ledger
      ? 'Blockchain ledger enabled.'
      : 'Blockchain ledger disabled (set BLOCKCHAIN_RPC_URL, BLOCKCHAIN_PRIVATE_KEY and BLOCKCHAIN_CONTRACT_ADDRESS to enable).');
    const deviceKeys = parseDeviceKeys(process.env.DEVICE_API_KEYS);
    if (deviceKeys.size === 0) {
      console.log('No DEVICE_API_KEYS configured: only devices registered by an administrator can upload.');
    }
    const offlineAfterMs = parseOfflineAfter(process.env.DEVICE_OFFLINE_AFTER_SECONDS);
    const app = createApp({ auth, db, ledger, deviceKeys, offlineAfterMs });
    const port = process.env.PORT || 5000;
    app.listen(port, () => {
      console.log(`Cold Chain Backend running on port ${port}`);
    });
    setInterval(() => {
      app.locals.checkForOutages().catch((error) => {
        console.error('Outage check failed:', error.code || error.name || 'unknown error');
      });
    }, Math.min(offlineAfterMs / 2, 15_000));
  } catch (error) {
    console.error('Unable to start Cold Chain Backend:', error.message);
    process.exitCode = 1;
  }
}

module.exports = { createApp };
