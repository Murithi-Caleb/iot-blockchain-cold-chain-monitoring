# Sensor node

`Sensor_Node/Sensor_Node.ino` runs on a NodeMCU (ESP8266) with two DHT11 sensors, gas sensors, a fan relay and status LEDs. Every 5 seconds it sends the average temperature and humidity to the backend. If no sensor works, it sends nothing.

## Wiring (GPIO)

| Part | GPIO |
|---|---|
| DHT11 #1 data | 14 |
| DHT11 #2 data | 12 |
| Gas sensor (analog) | A0 |
| Gas sensor (digital) | 13 |
| Fan relay | 5 |
| Alarm LED | 4 |
| Wi-Fi LED | 15 |

Power the fan from its own supply through the relay, never from a GPIO pin. Keep analog inputs within the board's limit.

## Set up

1. In the Arduino IDE install the ESP8266 board package and the libraries **DHT sensor library** (Adafruit) and **Adafruit Unified Sensor**.
2. In the admin dashboard open **Devices**, register `ESP8266_NODE_01` (the sketch's `DEVICE_ID`) and copy the key it shows. Without registration, set `DEVICE_API_KEYS=ESP8266_NODE_01:<key>` in `07_Backend/.env` instead.
3. Copy `Sensor_Node/secrets.example.h` to `Sensor_Node/secrets.h` and set Wi-Fi, the backend's IP address and the same key.
4. Upload, then open Serial Monitor at 115200 baud.
5. To change which batch the device reports for, open `http://<device-ip>/` on the same network.

## What the backend accepts

`POST /api/sensor-data` with header `X-Device-Key` and body:

```json
{ "device_id": "ESP8266_NODE_01", "batch_id": "BATCH-...", "temperature": 4.2, "humidity": 78.5 }
```

A wrong key returns 401, an unknown batch 404, and impossible values 400.

## Limitations

- The connection is plain HTTP, so someone on the same network could capture the key. Use a trusted network for demonstrations.
- The device status page has no login: anyone on the network can change the batch ID.
- Readings are not buffered during a Wi-Fi outage.
- DHT11 is accurate to about ±2 °C and does not read reliably at very high humidity. A DHT22 is recommended.
- The local fan and alarm limits (2–8 °C, 40–85 %) are set in the sketch and are independent of the backend's threshold profiles.
- Gas readings are used only for the local alarm and are not sent.
