'use strict';

const express = require('express');
const { ServiceError, statusForServiceError } = require('../serviceError');

const BATCH_ID_PATTERN = /^BATCH-\d{1,20}$/;

// Routes (mounted under /api):
//   GET  /batches/:batchId/movements   any application role
//   POST /batches/:batchId/movements   supply_chain_operator
//
// `onRecorded(movement)` runs after a movement is stored (used to start anchoring).
function createMovementRouter({ authMiddleware, requireOperator, requireBatchViewer, movement, onRecorded }) {
  const router = express.Router();

  const fail = (res, error) => {
    if (error instanceof ServiceError) {
      return res.status(statusForServiceError(error)).json({ error: error.message });
    }
    console.error('Movement request failed:', error.code || error.name || 'unknown error');
    return res.status(500).json({ error: 'Internal server error' });
  };

  const validBatchId = (req, res, next) => (BATCH_ID_PATTERN.test(req.params.batchId)
    ? next()
    : res.status(400).json({ error: 'Invalid traceability ID format.' }));

  router.get('/batches/:batchId/movements', authMiddleware, requireBatchViewer, validBatchId, async (req, res) => {
    try {
      return res.json({ data: await movement.list(req.params.batchId) });
    } catch (error) {
      return fail(res, error);
    }
  });

  router.post('/batches/:batchId/movements', authMiddleware, requireOperator, validBatchId, async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const record = await movement.record(req.params.batchId, req.authUser, body);
      if (onRecorded) onRecorded(record);
      return res.status(201).json({ message: 'Movement recorded.', data: record });
    } catch (error) {
      return fail(res, error);
    }
  });

  return router;
}

module.exports = { createMovementRouter };
