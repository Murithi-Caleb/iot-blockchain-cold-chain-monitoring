'use strict';

const express = require('express');
const { ServiceError, statusForServiceError } = require('../serviceError');
const { DEVICE_ID_PATTERN } = require('../ingestion');

// Routes (all mounted under /api):
//   GET   /devices                  any application role
//   POST  /devices                  system_admin   (returns the upload key once)
//   PATCH /devices/:deviceId        system_admin
//   POST  /devices/:deviceId/key    system_admin   (new key, returned once)
//   GET   /device-outages?status=   any application role
function createDeviceRouter({ authMiddleware, requireBatchViewer, requireSystemAdmin, devices }) {
  const router = express.Router();

  const handle = (work) => async (req, res) => {
    try {
      return await work(req, res);
    } catch (error) {
      if (error instanceof ServiceError) {
        return res.status(statusForServiceError(error)).json({ error: error.message });
      }
      console.error('Device request failed:', error.code || error.name || 'unknown error');
      return res.status(500).json({ error: 'Internal server error' });
    }
  };

  const validDeviceId = (req, res, next) => (DEVICE_ID_PATTERN.test(req.params.deviceId)
    ? next()
    : res.status(400).json({ error: 'Invalid device ID format.' }));

  const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
  const audit = (action, req, deviceId) => console.info('System administrator action:', {
    action,
    actor_uid: req.authUser.uid,
    device_id: deviceId
  });
  // The response carries a secret, so nothing on the way may keep a copy.
  const sendWithKey = (res, status, { device, key }) => res
    .status(status)
    .set('Cache-Control', 'no-store')
    .json({ data: device, device_key: key });

  router.get('/devices', authMiddleware, requireBatchViewer, handle(async (req, res) => (
    res.json({ data: await devices.list() })
  )));

  router.get('/device-outages', authMiddleware, requireBatchViewer, handle(async (req, res) => (
    res.json({ data: await devices.listOutages({ status: req.query.status }) })
  )));

  router.post('/devices', authMiddleware, requireSystemAdmin, handle(async (req, res) => {
    const result = await devices.register(bodyOf(req), req.authUser);
    audit('register_device', req, result.device.device_id);
    return sendWithKey(res, 201, result);
  }));

  router.patch('/devices/:deviceId', authMiddleware, requireSystemAdmin, validDeviceId, handle(async (req, res) => {
    const device = await devices.update(req.params.deviceId, bodyOf(req), req.authUser);
    audit('update_device', req, device.device_id);
    return res.json({ data: device });
  }));

  router.post('/devices/:deviceId/key', authMiddleware, requireSystemAdmin, validDeviceId, handle(async (req, res) => {
    const result = await devices.rotateKey(req.params.deviceId, req.authUser);
    audit('replace_device_key', req, result.device.device_id);
    return sendWithKey(res, 200, result);
  }));

  return router;
}

module.exports = { createDeviceRouter };
