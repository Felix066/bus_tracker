# WHERE IS MY BUS — Test Report

**Last Updated:** 2026-12-23
**Automated Test Run Status:** 74 / 74 PASSED (0 FAILED) across all 4 suites

---

## Final Phase Status Table

| Phase | Implementation | Automated Tests | Final Status |
|---|---|---|---|
| 1 | Audit & permanent tracking docs | Codebase inspection complete | VERIFIED |
| 2 | Additive DB migration (`20261223_01_trip_routing_fields.sql`) | `P2.1` passed + live Supabase applied (`Success. No rows returned`) | VERIFIED |
| 3 | Provider-independent routing adapter (`OSRM`), decoupled start & idempotency | `P3.1 & P3.2` passed | VERIFIED (automated) |
| 4 | Nearest-segment projection, monotonic progress & Leaflet route line | `P4.1`, `P6.1 & P4.2` passed (browser visual check pending) | VERIFIED (logic/API) |
| 5 | Configurable non-overlapping GPS accuracy tiers & filtering | `P5.1` passed | VERIFIED (automated) |
| 6 | Offline queue hardening, stale/out-of-order rejection & recovery UI | `P6.1 & P4.2` passed (real-phone check pending) | VERIFIED (backend/logic) |
| 7 | Persistent deviation detection & cooldown rerouting | `P7.1` passed | VERIFIED (automated) |
| 8 | Explicit morning/evening trip separation (no 12 PM clock check) | `P8.1` passed | VERIFIED (automated) |
| 9 | Multi-tenant hardening (`js/road-eta.js`, strict backend auth, cross-tenant checks) | `P9.1`, `SEC.1..3`, `DEST.1`, `PROF.1` passed | VERIFIED (automated) |
| 10 | 8-bus concurrent test, failure/restart/recovery & full regression | `P10.1`, all 4 suites passed (74/74) | VERIFIED (automated) |

---

## Automated Test Suite Results (2026-12-23)

All backend tests executed locally against the in-memory mock Supabase harness and deterministic mock `RoutingAdapter`:
- `backend/tests/regression.test.js`: **20 / 20 passed** (0 failed)
- `backend/tests/production-readiness.test.js`: **24 / 24 passed** (0 failed)
- `backend/tests/multi-tenant-pin-e2e.test.js`: **21 / 21 passed** (0 failed)
- `backend/tests/routing-reliability.test.js`: **9 / 9 passed** (0 failed)

### Bug Found & Fixed During Testing
- **Cross-trip `current_bus_locations` comparison bug (`backend/server.js`):** On `POST /api/location/submit`, a newly started trip's first GPS fix was previously compared against the prior ended trip's `current_bus_locations` row, risking false `gps_jump_detected` / `out_of_order_seq` rejections. Fixed via `const isSameTripLoc = Boolean(existingLoc && existingLoc.trip_id === trip_id);`.

## Clearly Separated Verification Scope

### Tested and Passed (Automated)
- Non-overlapping configurable GPS accuracy tiers (`invalid`, `good`, `acceptable`, `poor`, `very_poor`) and env override.
- Concurrent idempotent `POST /api/trip/start` and `POST /api/trip/:trip_id/route/generate`.
- Unreliable initial GPS skipped without calling OSRM; routing `502` failure keeps ordinary live GPS running.
- Out-of-order `client_seq`, stale (>2m) offline replay, and poor accuracy readings blocked from advancing progress.
- Nearest-segment projection, monotonic progress, jump cap, and original geometry immutability.
- Server restart hydration (`GET /api/trip/active/me` restores persisted route + progress).
- Persistent deviation confirmation (3 consecutive reliable off-route fixes), reroute history preservation, and cooldown (`429`).
- Evening trip skipping routing completely with empty route geometry.
- Cross-tenant rejection (`403`) on route generation and public route retrieval, plus Supabase outage returning `503`.
- 8 simultaneous buses generating independent routes and advancing independent monotonic progress.

### Applied in Live Supabase
- `supabase/migrations/20261223_01_trip_routing_fields.sql` executed in live Supabase SQL Editor: **`Success. No rows returned`**.

### Requires Manual / Real-World Verification
- Visual Leaflet verification on desktop and mobile browsers (full dashed route + remaining blue route shortening smoothly, clearing on evening trips).
- Real Android/iOS device field testing for GPS accuracy tiers, screen lock, OS background throttling, cellular dropouts, and live OSRM latency/rate limits.

## Known Technical Limitations
- True background GPS after force-stopping a browser or PWA requires a native Android foreground service (not possible in standard browser JavaScript).
- Public OSRM demo server (`https://router.project-osrm.org`) is rate-limited for heavy production traffic; `RoutingAdapter` supports swapping to a self-hosted OSRM instance or another provider (`openrouteservice`, `here`, `google_routes`) via `ROUTING_PROVIDER` / `OSRM_BASE_URL` env vars.
- In-memory mutex maps (`tripStartLocks`, `routeGenLocks`) prevent concurrent duplicates within a single Node instance; multi-instance deployments rely on the DB partial unique index `idx_trips_one_active_per_bus`.
