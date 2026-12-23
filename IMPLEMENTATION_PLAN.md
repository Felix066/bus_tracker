# WHERE IS MY BUS — Implementation Plan

**Last Updated:** 2026-12-23 (Revision 2 — Added Mandatory Reliability, Idempotency & Security Requirements)
**Status:** Phase 1 Audit Completed — Revised Plan Awaiting Review Before Phase 2 Code Changes
**Repository:** `bus_track` (Express + Supabase PostgreSQL + Vanilla HTML/CSS/JS + Leaflet/OSM)

---

## 1. Existing Architecture Summary (Phase 1 Audit)

### 1.1 Tech Stack & Layout
- **Frontend:** Vanilla HTML/CSS/JS pages served statically (PWA via `sw.js`, `manifest*.json`).
  - Entry / Institution Gate: `index.html`
  - Student Portal: `student-login.html`, `google-callback.html`, `student-dashboard.html`, `student-console.html`
  - Driver Portal: `driver-login.html`, `driver-dashboard.html`
  - Admin Portal: `admin-login.html`, `admin-dashboard.html`, `admin-sos.html`
  - Super Admin Portal: `super-admin-login.html`, `super-admin.html`
- **Backend:** Node.js + Express (`backend/server.js`), with ETA/presence modules under `backend/src/eta/` (`ETABroadcast.js`, `ETACache.js`, `ETALock.js`, `ETAPollerManager.js`, `ETAProvider.js`, `etaUtils.js`, `ViewerService.js`).
- **Database:** Supabase PostgreSQL with versioned migrations in `supabase/migrations/`:
  - `20261105_01_multi_institution_schema.sql`
  - `20261105_02_migrate_existing_data.sql`
  - `20261105_03_rls_policies.sql`
  - `20261105_04_institutional_pins_and_composite_keys.sql`
- **Maps & Routing:** Leaflet (`js/leaflet.js`, `js/map.js`) with backend tile proxy (`/tiles/{z}/{x}/{y}`) + OSM/CARTO fallback; ETA engine in `js/road-eta.js` and `backend/src/eta/ETAProvider.js`.
- **Tests:** `backend/tests/regression.test.js`, `backend/tests/production-readiness.test.js`, `backend/tests/multi-tenant-pin-e2e.test.js`.

### 1.2 Existing GPS, Trip & Multi-Tenant Capabilities
- **Driver GPS (`js/trip.js`, `driver-dashboard.html`):**
  - Uses `navigator.geolocation.watchPosition`, `KalmanFilter` (`js/kalman.js`), Screen Wake Lock API, `wimb_pending_gps` offline queue (capped at 20 points), `visibilitychange` keep-alive pings to `sw.js`, and 30s heartbeat to `POST /api/trip/heartbeat`.
  - `POST /api/trip/start`, `POST /api/trip/heartbeat`, and `POST /api/location/submit` upsert `driver_sessions` (`is_online: true`, `last_seen: now`) and update `current_bus_locations`.
- **Student Tracking (`js/dashboard.js`, `js/student-console.js`, `js/road-eta.js`):**
  - `js/dashboard.js` loads `/api/public/buses?institution_id=...`, subscribes to Realtime (`buses`, `driver_sessions`, `trips`, `current_bus_locations`), and shows active trips as `ONLINE` with a 15s refresh.
  - `js/road-eta.js` loads destination from `/api/public/destination` (**gap:** does not yet pass `?institution_id=`).
- **Admin Dashboard (`admin-dashboard.html`, `js/admin-dashboard.js`):**
  - Displays institution-scoped fleet, `Total Fleet` & `Active Buses` KPIs, activity history, trip history, destination config (`GET/POST /api/admin/destination` scoped by `institution_id`), and institution profile/PIN/credential management.
- **Multi-Tenant Foundation:**
  - `public.institutions` already serves as the tenant table (`institution_id` FK across `buses`, `drivers`, `admins`, `trips`, `driver_sessions`, `current_bus_locations`, `destinations`, `admin_logs`, `sos_alerts`).
  - **Note:** The roadmap refers to `colleges` / `college_id`; we will **reuse** the existing `institutions` / `institution_id` schema rather than duplicating tables, preserving full backwards compatibility.

### 1.3 Key Gaps Identified for Phases 2–10
1. **Trip Route Storage:** `public.trips` lacks `start_lat`, `start_lng`, `destination_id` / `dest_lat` / `dest_lng`, `route_geometry`, `route_provider`, `route_status`, `route_progress_m`, `route_total_m`, `last_reliable_lat`, `last_reliable_lng`, `last_reliable_accuracy`, `last_reliable_at`, `last_seq`.
2. **Routing Adapter:** No provider-independent routing adapter isolating OSRM from Leaflet/tracking (enabling future OpenRouteService / HERE / Google Routes swaps).
3. **Morning Road Route Generation:** Morning trip start does not yet wait for a reliable initial GPS fix, generate road geometry once via OSRM, persist it to the trip, and reload it on reconnect.
4. **Dynamic Route-Line Updates:** Leaflet polyline shortening via nearest-segment projection with monotonic progress, jump protection, and separate `full_route_geometry` vs displayed remaining route is not yet implemented.
5. **GPS Accuracy Filtering & Sequence Ordering:** `POST /api/location/submit` validates speed/teleportation, but does not yet enforce configurable accuracy thresholds (0–15m good, 15–30m acceptable, 30–50m poor, >50m very poor), reject negative/invalid accuracy, or reject out-of-order updates via sequence numbers/timestamps.
6. **Disconnection Recovery UI:** Needs distinct `GPS unavailable` vs `Connection lost` status badges while preserving the last reliable marker and remaining route line.
7. **Deviation Detection & Rerouting:** Needs persistent-evidence deviation detection (distinguishing poor accuracy from real deviation) with rate-limited rerouting and historical route retention.
8. **Morning/Evening Separation:** Explicit `trip_type` gating must disable routing API calls and route lines for `evening` trips without relying on a hardcoded 12:00 PM clock check.
9. **Multi-Tenant Gaps:** `js/road-eta.js` line 67 calls `/api/public/destination` without `?institution_id=`; `driver_sessions.bus_id` is globally `UNIQUE` in `supabase/admin_v2_schema.sql` (should be reviewed for composite `(institution_id, bus_id)` safety).

### 1.4 Existing Functionality That Must Not Break
- Google OAuth student login (`student-login.html`, `google-callback.html`).
- Multi-institution WIMB access code & 8–10 digit PIN authentication (`index.html`, `admin-login.html`, `driver-login.html`, `super-admin-login.html`).
- Driver `Start Trip` / `End Trip` lifecycle, Wake Lock, offline GPS queue, and heartbeat.
- Student live bus list, `student-console.html` tracking, and call driver links.
- Admin fleet CRUD, inline driver editing, SOS alerts, trip history, activity history, institution profile & credential management.
- All 65 existing automated tests (`regression.test.js`, `production-readiness.test.js`, `multi-tenant-pin-e2e.test.js`).

---

## 2. Phased Implementation Plan

| Phase | Goal | Key Deliverables |
|---|---|---|
| **Phase 1** | Existing Project Audit | Architecture audit & permanent tracking docs (no app code changes). |
| **Phase 2** | Trip & Database Architecture | Safe additive migration (`supabase/migrations/20261223_01_trip_routing_fields.sql`) for trip start/dest coords, route geometry, **persisted route progress**, provider metadata, reliable GPS fields, idempotency keys & sequence number, preserving `institutions`/`institution_id`. |
| **Phase 3** | Morning Road Route Generation | Provider-independent routing adapter (`backend/src/routing/RoutingAdapter.js` with OSRM provider). **Separate initial GPS acquisition from trip activation**; **idempotent trip-start & route-generation** with server-side locking/dedup; routing API failure never blocks ordinary GPS tracking. |
| **Phase 4** | Dynamic Road Route-Line Updates | Nearest-segment projection, monotonic progress **persisted in Supabase** so server restarts/reconnections never reset progress, remaining polyline rendering in `js/map.js` / `js/student-console.js` without mutating original full geometry. |
| **Phase 5** | GPS Accuracy & Filtering | Configurable, **non-overlapping accuracy threshold boundaries** (`good`: `0–15`, `acceptable`: `>15–30`, `poor`: `>30–50`, `very_poor`: `>50`, `invalid`: missing/`NaN`/`<0`), jump/speed/direction checks, sequence ordering, last reliable position storage. |
| **Phase 6** | Disconnection Recovery | **Route line independent of GPS availability**; preserve last reliable marker & remaining route on poor GPS or network loss; **review & harden existing `wimb_pending_gps` offline queue** so stale/out-of-order points never display as live or falsely advance progress; separate GPS-loss vs internet-loss UI states. |
| **Phase 7** | Deviation Detection & Rerouting | Persistent deviation confirmation, cooldown-controlled rerouting, replacement geometry stored per trip with original geometry retained. |
| **Phase 8** | Morning/Evening Trip Separation | Explicit `trip_type` routing gate (no noon clock check); evening trips keep live GPS with zero routing calls or route line. |
| **Phase 9** | Multi-Tenant Hardening | Fix `js/road-eta.js` `?institution_id=`; **strict backend authorization** for route generation, destination retrieval & GPS updates (never trust frontend-supplied `institution_id` or destination coordinates); verify composite/RLS isolation & cross-tenant automated tests. |
| **Phase 10** | System Reliability Audit | **8-bus simultaneous tracking test** (independent routes, progress, GPS & trip associations), **failure/recovery tests** (route API failure, Supabase failure, server restart, reconnection), full regression, updated `TEST_REPORT.md` distinguishing automated vs real-device verification. |

## 2.1 Additional Mandatory Engineering Requirements (Revision 2)

1. **Decoupled Initial GPS Acquisition & Trip Activation (Phase 3):**
   - Starting a trip activates trip tracking (`status = 'active'`, ordinary live GPS begins immediately) independently of route generation (`route_status = 'pending_gps'`).
   - Route generation waits until a reliable initial GPS reading (per configured threshold) is received.
   - If the routing API fails (`route_status = 'failed'`), ordinary live GPS tracking continues uninterrupted; retry is rate-limited/backoff-controlled.
2. **Idempotent Trip Start & Route Generation (Phases 2 & 3):**
   - `POST /api/trip/start` returns an existing active trip for the same `(institution_id, bus_id, driver_id)` instead of creating duplicates when tapped repeatedly, retried, or sent concurrently (enforced by partial unique index / server-side lock + client in-flight guard).
   - Route generation uses an idempotent request lock / `route_status` state machine (`pending_gps` -> `generating` -> `ready` | `failed`) so simultaneous requests never trigger duplicate OSRM calls.
3. **Persisted Route Progress in Supabase (Phases 2 & 4):**
   - Store `route_progress_m`, `route_progress_fraction`, `route_segment_index`, `remaining_route_geometry` (or recomputed deterministically from persisted `route_geometry` + `route_progress_m`), and `last_reliable_*` fields in `public.trips` in Supabase.
   - Server restarts and client reconnections always hydrate progress from Supabase — never resetting the bus to the start of the route.
4. **Offline GPS Queue Hardening (`wimb_pending_gps`) (Phase 6):**
   - Audit and upgrade the existing `wimb_pending_gps` queue in `js/trip.js` to attach monotonic `client_seq` and `recorded_at` timestamps to every queued point.
   - Server rejects stale/out-of-order points from updating `current_bus_locations` (live position) or advancing `route_progress_m`, while preserving accepted fresh readings cleanly.
5. **Route Line Independence from GPS Availability (Phase 6):**
   - Poor GPS accuracy, GPS signal loss, or internet disconnection must **never** clear or hide the last reliable bus marker or remaining road route geometry; UI displays clear staleness/status indicators (`Location unavailable`, `Connection lost`, last-updated timestamp).
6. **Strict Backend Authorization (Phase 9):**
   - Route generation, destination lookup/updates, and GPS submissions must derive `institution_id`, destination coordinates, bus ownership, and trip ownership strictly from server-side authenticated context and database records.
   - Never trust `institution_id` or destination coordinates supplied by the frontend without server-side verification.
7. **Eight-Bus Simultaneous Tracking Test (Phase 10):**
   - Automated integration test simulating **8 buses concurrently** with distinct start positions, verifying independent route generation, monotonic route progress, GPS updates, and trip/bus associations with zero cross-contamination.
8. **Configurable, Non-Overlapping GPS Accuracy Thresholds (Phase 5):**
   - Define single-source-of-truth config (env-overridable with safe defaults) using strict half-open intervals so every numeric accuracy falls into exactly one tier:
     - `invalid`: missing, `null`, `NaN`, non-finite, or `< 0` m
     - `good`: `0 <= accuracy <= 15` m
     - `acceptable`: `15 < accuracy <= 30` m
     - `poor`: `30 < accuracy <= 50` m
     - `very_poor`: `accuracy > 50` m
   - Only `good` and `acceptable` readings advance route progress (subject to jump/speed/direction checks).
9. **Resilience & Recovery Test Matrix (Phase 10):**
   - Explicitly test: (a) routing API failure (trip & GPS continue), (b) Supabase failure (graceful 503/no false success), (c) backend server restart (persisted trip + route + progress resume without reset), and (d) client reconnection (no stale replay overwriting live state).
10. **Strict Per-Task Tracker & Test Report Discipline (All Phases):**
    - Update `TASK_TRACKER.md`, `IMPLEMENTATION_LOG.md`, and `TEST_REPORT.md` immediately after every individual task.
    - Never mark any task `VERIFIED` without recorded, passing test evidence.

## 3. Approval & Non-Destructive Rules
- No destructive migrations (`DROP TABLE`, `TRUNCATE`, deleting live records).
- Do not register any additional production college (only Providence College of Engineering remains deployed).
- Do not overwrite existing user work or force-push Git.
- Awaiting user review of the revised Phase 1 audit, plan, and task tracker before starting Phase 2 code changes.
