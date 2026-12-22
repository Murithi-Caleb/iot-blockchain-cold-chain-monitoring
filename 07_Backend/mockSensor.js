'use strict';

// Sends made-up readings so the system can be demonstrated without hardware.
// Never use its output as evaluation data.
//
//   node mockSensor.js BATCH-1790981450938 [--spike] [--interval=5]
//
// --spike raises the temperature for a few readings in every cycle, to trigger an alert.
// Uses the first device in DEVICE_API_KEYS (07_Backend/.env).
require('dotenv').config({ quiet: true });
const { parseDeviceKeys } = require('./ingestion');

const args = process.argv.slice(2);
const batchId = args.find((arg) => /^BATCH-\d+$/.test(arg));
const spike = args.includes('--spike');
const seconds = Number(args.find((arg) => arg.startsWith('--interval='))?.split('=')[1]) || 5;
const [device] = parseDeviceKeys(process.env.DEVICE_API_KEYS);

if (!batchId || !device) {
  console.error('Usage: node mockSensor.js BATCH-<digits> [--spike] [--interval=5]');
  console.error('DEVICE_API_KEYS must be set in .env.');
  process.exit(1);
}

const [deviceId, deviceKey] = device;
const url = `http://localhost:${process.env.PORT || 5000}/api/sensor-data`;
const between = (min, max) => Number((min + Math.random() * (max - min)).toFixed(1));
let count = 0;

async function send() {
  const hot = spike && count % 10 >= 4 && count % 10 < 7;
  count += 1;
  const reading = {
    device_id: deviceId,
    batch_id: batchId,
    temperature: hot ? between(9, 11) : between(3, 5),
    humidity: between(88, 92)
  };
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Key': deviceKey },
      body: JSON.stringify(reading)
    });
    const body = await response.json();
    console.log(response.status, `${reading.temperature} °C`, `${reading.humidity} %`, body.error || '');
  } catch (error) {
    console.error('Backend unreachable:', error.cause?.code || error.message);
  }
}

send();
setInterval(send, seconds * 1000);
