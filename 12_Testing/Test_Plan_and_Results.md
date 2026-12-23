# Test Plan and Results

**Automated run:** 23 December 2026, Node.js 24.18.0, on commit `edf6054` plus uncommitted changes.

| Suite | Tests | Passed | Failed | Raw output |
|---|---|---|---|---|
| Backend (`07_Backend`) | 167 | 167 | 0 | [evidence/backend.txt](evidence/backend.txt) |
| Smart contract (`10_Blockchain`) | 9 | 9 | 0 | [evidence/contract.txt](evidence/contract.txt) |

The frontend has no automated tests. Its production build succeeds.

## 1. What the automated tests do and do not show

The backend tests start the real API and call it over HTTP, but replace Firebase and the blockchain with in-memory stand-ins. The contract tests run the real contract on Hardhat's local network. Together they show that the logic is correct. They do **not** show that the hardware, live Firebase, a live blockchain network or the dashboard work together. Section 3 covers that.

Repeat the run:

```powershell
cd 07_Backend;    npm install; npm test
cd ../10_Blockchain; npm install; npm test
```

## 2. Automated coverage

### Acceptance criteria

"Logic" means the backend part is tested; the criterion still needs its manual test in section 3.

| Criterion | Automated evidence (test file in `07_Backend` unless stated) | Result |
|---|---|---|
| A1 Sensor data availability | `devicesApi`, `integrity`: valid readings stored; wrong keys and impossible values refused | Logic passed |
| A2 Dashboard display | None | Not tested |
| A3 Near-real-time update | None | Not tested |
| A4 Historical monitoring | `adminRouter`: recent readings returned in chronological order | Logic passed |
| A5 Alert function | `coldchain/evaluator`, `coldchainApi`: a breach opens one event, which resolves on recovery | Logic passed |
| A6 Record creation | `blockchainApi`; `ColdChainRegistry` in `10_Blockchain`: record anchored and event emitted | Logic passed |
| A7 Record linking | `blockchain/service`: transaction stored against the record it protects | Logic passed |
| A8 Integrity verification | `blockchain/service`, `blockchainApi`: unchanged records verify | Logic passed |
| A9 Tamper detection | `integrity`, `blockchain/service`, `compliance/service`: edited or deleted records detected | Logic passed |
| A10 Batch registration | `adminRouter`, `blockchainApi`: ID issued; invalid details refused | Logic passed |
| A11 QR generation | None | Not tested |
| A12 QR retrieval | None | Not tested |
| A13 Movement history | `integrity`: movements listed in order with from and to locations | Logic passed |
| A14 Traceability completeness | None | Not tested |

### Devices and security

| Requirement | Automated evidence | Result |
|---|---|---|
| FR-004 Device registration | `devices/service`, `devicesApi`: register, edit, replace key, deactivate | Logic passed |
| FR-025, NFR-009 Device status | `devices/service`: online, offline and never connected; one outage per silence, closed on reconnection | Logic passed |
| FR-027 Sensor becomes unavailable | `devicesApi`: excursion flagged `signal_lost`, kept open, resolves on recovery | Logic passed |
| SEC-003 No plaintext secrets | `devices/service`: only the key's hash is stored. Keys in `.env` are plaintext on the server | Passed for registered devices |
| SEC-004, SEC-005, SEC-007 Authorization | `adminRouter`, `devicesApi`, `coldchainApi`, `complianceApi`: each role limited to its own actions | Logic passed |
| SEC-008 Sensor validation | `integrity`: malformed IDs and impossible values refused | Logic passed |
| SEC-012 Contract write access | `ColdChainRegistry`: only authorised writers can anchor | Passed |

## 3. Manual system tests

**None of these has been run yet.** Fill in the result, date and evidence file as each is done, and store screenshots in `evidence/`. A criterion is met only once its evidence is recorded (Acceptance and Evaluation Criteria, section 7).

| ID | Covers | Steps | Expected | Result | Date | Evidence |
|---|---|---|---|---|---|---|
| M1 | FR-004 | As administrator open Devices and register `ESP8266_NODE_01`; put the key in `secrets.h` and upload the sketch | Key shown once; device becomes Online | Not run | | |
| M2 | A1, A2, NFR-002 | Set a batch on the device; compare its status page with the batch page | Same values, visible within about 15 s (5 s sending, 10 s refresh) | Not run | | |
| M3 | A3 | Time 10 readings from Serial Monitor to the dashboard | Record each time and the average | Not run | | |
| M4 | A4 | Leave the device running for 30 minutes; reload the batch page | Chart shows the recorded history | Not run | | |
| M5 | A5 | Warm the sensor above the limit, then let it recover | Alert opens, then resolves after 2 in-range readings | Not run | | |
| M6 | FR-025 | Unplug the device for 2 minutes, then reconnect it | Offline warning within about 90 s (60 s limit, 15 s check, 10 s refresh); clears on reconnection | Not run | | |
| M7 | FR-027 | Unplug the device during an excursion | Event shows Signal lost; certificate refused | Not run | | |
| M8 | A6, A7, A8 | With the ledger enabled, register a batch and open Verification | Verified, with a transaction hash | Not run | | |
| M9 | A9 | Edit a stored batch in the Firebase console and verify again | Tampering reported | Not run | | |
| M10 | A10, A11, A12 | Print a batch label and scan it with a phone | The correct batch opens after sign-in | Not run | | |
| M11 | A13, A14 | Record storage, transit and delivery; view as a traceability user | Origin, every move and destination in order | Not run | | |
| M12 | NFR-001, NFR-003 | Time 10 ordinary page loads in the browser's Network tab | 3 seconds or less each | Not run | | |
| M13 | SEC-002, SEC-005 | Sign in with a wrong password; open `/admin` as an operator | Both refused | Not run | | |

## 4. Known limitations

- The DHT11 in the current build is accurate to about ±2 °C, so M5 shows that alerts work, not measurement accuracy.
- Do not use `mockSensor.js` output as evaluation data; its readings are invented.
- A gap in readings outside an excursion is recorded as an outage but does not block a certificate.
