# Backend

The API uses Firebase Authentication for user credentials and Firebase Realtime Database for application records. Passwords are handled by Firebase Authentication and are not stored in the Realtime Database.

## Configuration

Set `FIREBASE_DATABASE_URL` to the project's Realtime Database URL. Authenticate the Firebase Admin SDK using either:

- `FIREBASE_SERVICE_ACCOUNT_PATH`, pointing to a local service-account JSON file; or
- Application Default Credentials, for example with `GOOGLE_APPLICATION_CREDENTIALS` set in a local development environment.

The default service-account path is `07_Backend/serviceAccountKey.json`. Keep service-account files and `.env` files out of version control. `PORT` is optional and defaults to `5000`.

Enable the Email/Password sign-in provider in Firebase Authentication. Create the first user in Firebase Authentication, then grant that existing account the initial administrator role by running:

```powershell
npm run bootstrap-admin -- <firebase-auth-uid>
```

Run this command from `07_Backend`. It uses the configured Admin SDK credentials, preserves other custom claims, and does not expose an endpoint for unauthenticated administrator promotion.

## Authentication and roles

Clients sign users in and out with the Firebase client SDK. For protected API calls, send the resulting Firebase ID token as:

```text
Authorization: Bearer <firebase-id-token>
```

The API verifies token revocation and disabled-account status. User roles are held in Firebase Authentication custom claims:

- `system_admin`
- `supply_chain_operator`
- `authorized_traceability_user`

Role changes revoke the affected user's refresh tokens, and every protected request checks revocation. The user must sign in again to obtain a token with the new role. The backend does not accept role values from an unverified request or trust role fields in request bodies for authorization.

## System administrator API

All `/api/admin/*` routes require a valid `system_admin` token.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/auth/me` | Return the authenticated user's ID, email, display name, and role. |
| `GET` | `/api/admin/users` | List Firebase Authentication users. Supports the optional `page_token` query parameter. |
| `POST` | `/api/admin/users` | Create a user with `email`, `display_name`, `password`, and `role`. Passwords must be 12–128 characters and are never returned by the API. |
| `PATCH` | `/api/admin/users/:uid` | Update `email`, `display_name`, `role`, and/or `disabled`. |
| `DELETE` | `/api/admin/users/:uid` | Delete a user account. |

The API prevents an administrator from removing their own admin access and prevents disabling, demoting, or deleting the last active administrator. Email changes mark the address unverified. Firebase Authentication validates email addresses and account credentials. Administrative user changes are logged without passwords or email addresses.

## Batch and sensor API

| Method | Route | Required role | Purpose |
|---|---|---|---|
| `POST` | `/api/batches` | `supply_chain_operator` | Register a produce batch (`produce_type`, `quantity`, `source_location`). Returns the generated `traceability_id`. |
| `GET` | `/api/batches` | any application role | List registered batches, newest first (capped at 200). |
| `GET` | `/api/batches/:batchId` | any application role | Look up one batch by traceability ID (`BATCH-<digits>`). Returns 404 if unknown. |
| `GET` | `/api/batches/:batchId/readings` | any application role | Most recent environmental readings for the batch, oldest to newest. Optional `limit` (default 50, max 500). |
| `POST` | `/api/sensor-data` | device key (`X-Device-Key`) | Ingest a `device_id`, `batch_id`, `temperature`, `humidity` reading for a registered batch. |
| `GET` | `/api/batches/:batchId/movements` | any application role | Movement history, oldest first. |
| `POST` | `/api/batches/:batchId/movements` | `supply_chain_operator` | Record a move: `stage` (`In Storage`, `In Transit`, `Delivered`), `to_location`, optional `transport_unit` and `note`. |
| `POST` | `/api/batches/:batchId/movements/anchor` | `supply_chain_operator` | Anchor or retry all movements (needs the ledger). |

Batch registration is restricted to supply chain operators; system administrators and traceability users receive `403`. Reading batches is allowed for all three application roles; users with no role receive `403`.

Each sensor device has its own upload key (see the next section). A batch cannot be moved after delivery or after the buyer's decision.

## Sensor devices

An administrator registers each device in the dashboard (**Devices**). The server generates its upload key, shows it once and stores only a SHA-256 hash. Devices listed in `DEVICE_API_KEYS` (`.env`) also work without registration; once a device is registered, its `.env` key is ignored.

| Method | Route | Role | Purpose |
|---|---|---|---|
| `GET` | `/api/devices` | any app role | Devices with connection state (`online`, `offline`, `never_connected`), last contact and last batch. |
| `POST` | `/api/devices` | `system_admin` | Register: `device_id`, `sensor_type`, `location`, optional `unit` and `installed_on` (`YYYY-MM-DD`). Returns `device_key` once. |
| `PATCH` | `/api/devices/:deviceId` | `system_admin` | Change details, or `status` (`active`, `inactive`). An inactive device cannot upload. |
| `POST` | `/api/devices/:deviceId/key` | `system_admin` | Replace the upload key. The old one stops working at once. |
| `GET` | `/api/device-outages?status=` | any app role | Periods of silence, newest first. `status`: `all`, `open`, `resolved`. |

**Offline detection.** A device that sends no reading for `DEVICE_OFFLINE_AFTER_SECONDS` (default 60) is offline. The server checks at least every 15 seconds and records an outage, which closes when the device reports again. No outage is raised for a deactivated device, for a batch that was delivered or decided, or for time the backend itself was down.

**Silence during an excursion.** The event stays open and is returned with `signal_lost: true`: missing data does not show that conditions recovered, so the batch cannot be accepted. It resolves after 2 in-range readings, from the same device or a replacement reporting for that batch. If no sensor can report again, the buyer can only reject the batch.

Firebase layout: `IOT_DEVICE/{deviceId}` (details, key hash), `DEVICE_STATUS/{deviceId}` (last contact), `DEVICE_OUTAGE/{deviceId}/{outageId}`.

## Blockchain integrity layer

Raw data stays in Firebase. Only SHA-256 fingerprints of selected critical records are written to the `ColdChainRegistry` smart contract (see `10_Blockchain`). Verification re-hashes the current database contents and compares the result with the fingerprint stored on-chain.

Enable it by installing the one extra dependency and setting the variables in `.env.example`:

```powershell
npm install ethers
```

If `BLOCKCHAIN_RPC_URL`, `BLOCKCHAIN_PRIVATE_KEY` and `BLOCKCHAIN_CONTRACT_ADDRESS` are not all set, the server logs "Blockchain ledger disabled" and every other endpoint behaves as before.

| Method | Route | Required role | Purpose |
|---|---|---|---|
| `POST` | `/api/batches/:batchId/anchor` | `supply_chain_operator` | Start (or retry) anchoring the batch registration fingerprint. Returns `202`; anchoring continues in the background. New batches are anchored automatically. |
| `POST` | `/api/batches/:batchId/readings-digest` | `supply_chain_operator` | Anchor one fingerprint covering the batch's recorded sensor readings (latest 1000). Returns `400` if there are none. |
| `GET` | `/api/batches/:batchId/verification` | any application role | Recompute fingerprints and compare with the chain. Returns an overall status and per-record details with transaction links. |

Verification statuses: `verified`, `tampered` (database no longer matches the chain, the chain record is missing, the database has lost an anchored record, or the evidence behind a certificate has changed), `partial`, `pending`, `failed`, `not_anchored`, `unavailable` (ledger not configured or unreachable).

Firebase layout added: `BLOCKCHAIN_RECORD/{batchId}/{recordKey}` stores anchoring status, the fingerprint and the transaction hash. It is an index for the UI only; verification lists what the chain holds for the batch and compares both ways. `PRODUCE_MOVEMENT/{batchId}/{movementId}` stores movements (record type 4).

Code map: `blockchain/canonical.js` (deterministic hashing), `blockchain/ledger.js` (ethers adapter), `blockchain/service.js` (anchor/verify logic), `blockchain/abi.js` (contract ABI).

## Cold-chain monitoring: thresholds, events and alerts

Each batch is checked against a **threshold profile** (acceptable temperature and humidity range) chosen by its produce type: a profile whose key is the slug of the produce type (`Avocados` -> `avocados`), else the stored `default` profile, else a built-in 2-6 °C / 85-95 % placeholder. No produce-specific ranges are shipped; an administrator enters them (cite your source in the report).

Every reading posted to `/api/sensor-data` is evaluated in the background after it is stored (a failure here never rejects a reading). An **excursion** is a continuous period outside the range for one metric and direction. It opens an **event** (`COLD_CHAIN_EVENT/{batchId}/{eventId}`), tracks the peak, and resolves after 2 consecutive in-range readings. Severity is `warning` up to 2 °C / 5 % beyond the limit and `critical` beyond it. Resolved events are anchored on the blockchain automatically (record type 2); open events are not, because they are still changing.

| Method | Route | Role | Purpose |
|---|---|---|---|
| `GET` | `/api/thresholds` | any app role | Default and produce profiles. |
| `PUT` | `/api/thresholds/:profileKey` | `system_admin` | Create/update a profile (`default` or a produce slug). Body: `produce_type`, `temperature_min/max`, `humidity_min/max`. |
| `DELETE` | `/api/thresholds/:profileKey` | `system_admin` | Remove a produce profile (the default cannot be deleted). |
| `GET` | `/api/events?status=&limit=` | any app role | Events across batches, newest first. `status`: `all`, `open`, `resolved`, `unacknowledged`, `attention`. |
| `GET` | `/api/batches/:batchId/events` | any app role | Events of one batch. |
| `GET` | `/api/batches/:batchId/thresholds` | any app role | The limits that apply to the batch and where they come from. |
| `POST` | `/api/batches/:batchId/events/:eventId/acknowledge` | `supply_chain_operator` | Acknowledge an alert (optional `note`, 280 chars). |
| `POST` | `/api/batches/:batchId/events/anchor` | `supply_chain_operator` | Anchor/retry all resolved events (needs the ledger). |

Hashed event fields: id, batch, type, direction, severity, start/end, limits, unit, peak value/time, reading count, device. Acknowledgements and notes are not hashed (they change legitimately).

Demo the alerts with the simulator, which now takes the batch ID as an argument:

```powershell
node mockSensor.js BATCH-1790981450938 --spike --interval=3
```

Limitations: outages are not anchored on the blockchain and are not one of the buyer's acceptance checks, so a gap in the readings outside an excursion does not block a certificate.

## Admin bootstrap scripts

`bootstrapAdmin.js` (run through `npm run bootstrap-admin`) grants the initial administrator. The backend authorizes on the `role` custom claim. Never commit service-account files.

## Run and test

```powershell
npm install
npm test
npm start
```

The backend tests use Firebase Auth and database fakes, so they do not require project credentials or write to a live Firebase project.


## Buyer compliance decisions (certificate of compliance)

When a batch reaches the buyer, an **authorized traceability user** records one final decision:

- **Accept** (issue a certificate of compliance): allowed only if the backend's checks pass: sensor readings exist, no excursion is in progress, every critical excursion was acknowledged, and (when the ledger is on) the batch registration and every resolved event are anchored and verified.
- **Reject**: always allowed, but a reason is required.

Decisions are stored at `COMPLIANCE_DECISION/{batchId}` (one per batch, never changed) together with fingerprints of the readings and events they were based on, then anchored as record type 3 (`COMPLIANCE_DECISION`). Editing or deleting a stored decision is detected by verification.

| Method and path | Who |
| --- | --- |
| `GET /api/batches/:id/compliance` | any role: the decision, or the eligibility checks |
| `POST /api/batches/:id/compliance` `{decision, note}` | traceability user only |
| `POST /api/batches/:id/compliance/anchor` | traceability user only: retry anchoring |

Operators and administrators cannot decide. The certificate's readings and excursions are re-checked on every verification.
