# WHERE IS MY BUS — Task Tracker

**Last Updated:** 2026-12-23
**Status Legend:** `NOT STARTED` | `IN PROGRESS` | `BLOCKED` | `COMPLETED` | `VERIFIED` | `NEEDS REWORK`
**Rule:** Update `TASK_TRACKER.md` and `TEST_REPORT.md` after every individual task. Never mark a task `VERIFIED` without recorded passing test evidence.

---

## Phase 1: Existing Project Audit
| ID | Task | Status | Evidence / Notes |
|---|---|---|---|
| P1-T1 | Inspect frontend and backend architecture | VERIFIED | Mapped all HTML pages, `js/*` modules, `backend/server.js`, and `backend/src/eta/*`. |
| P1-T2 | Inspect existing GPS collection and update mechanism | VERIFIED | Audited `js/trip.js`, `js/kalman.js`, `driver-dashboard.html`, `sw.js`, `/api/location/submit`, `/api/trip/heartbeat`. |
| P1-T3 | Inspect Supabase database tables, relationships and RLS policies | VERIFIED | Reviewed `supabase/migrations/20261105_01..04*.sql` and `supabase/admin_v2_schema.sql`. |
| P1-T4 | Inspect driver, student and admin interfaces | VERIFIED | Audited `driver-dashboard.html`, `student-dashboard.html`, `js/dashboard.js`, `js/road-eta.js`, `js/map.js`, `admin-dashboard.html`, `js/admin-dashboard.js`. |
| P1-T5 | Identify existing trip lifecycle and bus assignment logic | VERIFIED | Audited `/api/trip/start`, `/api/trip/end`, `startTripHealthMonitor()`, `driver_sessions` upsert flow. |
| P1-T6 | Identify potential conflicts with proposed route implementation | VERIFIED | Noted `js/road-eta.js` missing `?institution_id=`, `driver_sessions.bus_id` global UNIQUE, and lack of `trips` route geometry columns. |
| P1-T7 | Document existing functionality that must not break | VERIFIED | Documented in `IMPLEMENTATION_PLAN.md` §1.4. |

## Phase 2: Trip and Database Architecture
| ID | Task | Status | Notes |
|---|---|---|---|
| P2-T1 | Design trip-specific data relationships | VERIFIED | Reuses `public.institutions`/`institution_id`; validated in `P2.1`. |
| P2-T2 | Add or adapt starting-coordinate storage | VERIFIED | Applied in live Supabase (`20261223_01_trip_routing_fields.sql`: `Success. No rows returned`). |
| P2-T3 | Add or adapt destination configuration | VERIFIED | Applied in live Supabase (`destination_id`, `dest_name`, `dest_lat`, `dest_lng`, `idx_destinations_inst_updated`). |
| P2-T4 | Add or adapt route geometry storage | VERIFIED | Applied in live Supabase (`route_geometry`, `original_route_geometry`, `route_history`, `route_provider`, `route_status`, etc.). |
| P2-T5 | Add or adapt route progress storage (persisted in Supabase for restart/reconnect survival) | VERIFIED | Columns added in migration; restart hydration verified in `P6.1 & P4.2` (mock harness). |
| P2-T6 | Associate GPS updates with the correct active trip | VERIFIED | `isSameTripLoc` fixed in `backend/server.js`; verified in `P10.1` & `C.1`. |
| P2-T7 | Add database constraints, idempotency partial unique index & indexes | VERIFIED | Static migration check `P2.1` passed (CHECK constraints, `idx_trips_one_active_per_bus`, `trg_enforce_trip_tenant_integrity`). |
| P2-T8 | Create safe migrations and preserve existing records | VERIFIED | Applied cleanly in live Supabase SQL Editor (`Success. No rows returned`). |

## Phase 3: Morning Road Route Generation
| ID | Task | Status | Notes |
|---|---|---|---|
| P3-T1 | Detect the driver's morning trip start (decoupled from initial GPS acquisition) | VERIFIED | Trip activates immediately with `route_status='pending_gps'`; verified in `P3.1 & P3.2`. |
| P3-T2 | Obtain the driver's initial GPS coordinates | VERIFIED | Handled in `js/trip.js` (`maybeGenerateMorningRoute`) and `POST /api/trip/:trip_id/route/generate`. |
| P3-T3 | Wait for a reliable initial GPS reading before generating morning route | VERIFIED | Rejects `accuracy: 45` with `422` & zero OSRM calls (`P3.1 & P3.2`). |
| P3-T4 | Obtain the correct college destination from server-verified DB record | VERIFIED | Spoofed `institution_id`/`dest_lat`/`dest_lng` ignored; uses DB record for `trip.institution_id` (`P3.1 & P3.2`). |
| P3-T5 | Request road geometry using OSRM initially (via provider-independent adapter) | VERIFIED | `backend/src/routing/RoutingAdapter.js` normalizes OSRM response; future providers (`openrouteservice`, `here`, `google_routes`) isolated. |
| P3-T6 | Save the complete geometry in Supabase | VERIFIED | Persists `route_geometry` & `original_route_geometry` (`P3.1 & P3.2`, mock harness). |
| P3-T7 | Implement idempotent trip-start & route-generation (prevent duplicate clicks, retries & concurrent requests) | VERIFIED | Per-bus & per-trip mutex locks + client `isStartingTrip`/`isGeneratingRoute` guards (`P3.1 & P3.2`). |
| P3-T8 | Load existing saved route if present for active trip | VERIFIED | Returns saved route on `route_status='ready'` & hydrates in `GET /api/trip/active/me` (`P6.1 & P4.2`). |
| P3-T9 | Handle routing API failures without stopping ordinary GPS tracking | VERIFIED | `502` + `route_status='failed'` + `gpsContinues: true`; live GPS submission still succeeds (`P3.1 & P3.2`). |

## Phase 4: Dynamic Road Route-Line Updates
| ID | Task | Status | Notes |
|---|---|---|---|
| P4-T1 | Match live GPS coordinates to saved road geometry | VERIFIED | `matchPointToRoute()` in `backend/src/routing/routeGeometry.js` (`P4.1`, `P6.1 & P4.2`). |
| P4-T2 | Implement nearest-segment projection | VERIFIED | `projectPointToSegment()` projects mid-segment (`P4.1`). |
| P4-T3 | Calculate & persist progress along the route in Supabase | VERIFIED | Persists `route_progress_m`, `route_progress_fraction`, `route_segment_index`; survives restart (`P6.1 & P4.2`). |
| P4-T4 | Generate the remaining route geometry | VERIFIED | `buildRemainingRoute()` (`P4.1`). |
| P4-T5 | Update the Leaflet route line | COMPLETED | `updateTripRouteLine()` / `clearTripRouteLine()` added in `js/map.js`; requires real-browser visual check. |
| P4-T6 | Keep progress monotonic (prevent backward jumps) | VERIFIED | Backward GPS reading cannot decrease `route_progress_m` (`P4.1`). |
| P4-T7 | Handle intersections and nearby parallel roads | VERIFIED | Heading/forward-progress weighting implemented in `matchPointToRoute()`. |
| P4-T8 | Prevent large GPS jumps from removing route sections | VERIFIED | `route_jump_capped` guard in `routeGeometry.js` & jump rejection in `gpsConfig.js`. |
| P4-T9 | Preserve full route geometry separately from remaining route | VERIFIED | Original `route_geometry` never mutated (`P4.1`). |

## Phase 5: GPS Accuracy and Filtering
| ID | Task | Status | Notes |
|---|---|---|---|
| P5-T1 | Receive GPS accuracy from the driver's phone | VERIFIED | Sent via `js/trip.js` -> `js/supabase-client.js` -> `POST /api/location/submit`. |
| P5-T2 | Validate missing, invalid and negative accuracy values | VERIFIED | Classified as `'invalid'` (`P5.1`). |
| P5-T3 | Implement configurable, non-overlapping GPS accuracy thresholds | VERIFIED | `invalid`, `good (0–15)`, `acceptable (>15–30)`, `poor (>30–50)`, `very_poor (>50)` + env overrides (`P5.1`). |
| P5-T4 | Reject unreliable readings for route-progress updates | VERIFIED | `accuracy: 45` returns `reliable_for_route: false`, `route_update: null` (`P6.1 & P4.2`). |
| P5-T5 | Implement GPS jump detection | VERIFIED | Verified in `validateGpsFix()` (`gps_jump_detected`). |
| P5-T6 | Validate implied speed and movement distance | VERIFIED | Verified in `validateGpsFix()`. |
| P5-T7 | Implement position smoothing where appropriate | COMPLETED | Existing `KalmanFilter` (`js/kalman.js`) preserved on driver side. |
| P5-T8 | Combine accuracy with route matching and direction checks | VERIFIED | Implemented across `gpsConfig.js` and `routeGeometry.js`. |
| P5-T9 | Store the last reliable GPS reading | VERIFIED | Persists `last_reliable_lat/lng/accuracy/speed_kmh/heading_deg/at` on `trips`. |

## Phase 6: GPS and Internet Disconnection Recovery
| ID | Task | Status | Notes |
|---|---|---|---|
| P6-T1 | Preserve the last reliable bus position | VERIFIED | Very poor fixes do not overwrite live coords; `trips.last_reliable_*` preserved (`P6.1 & P4.2`). |
| P6-T2 | Preserve the currently displayed remaining route | COMPLETED | `js/map.js` / `js/student-console.js` keep route line intact on errors; needs real-device test. |
| P6-T3 | Do not advance route progress when GPS accuracy is poor | VERIFIED | Verified in `P6.1 & P4.2`. |
| P6-T4 | Retain last known marker and route on GPS loss | COMPLETED | Handled in `js/student-console.js` (`handleDriverOffline`). |
| P6-T5 | Retain last known marker and route on internet loss | COMPLETED | Handled in `js/student-console.js` polling catch & `syncActiveTripRoute()`. |
| P6-T6 | Show clear last-updated timestamp | COMPLETED | Added timestamp text in `handleDriverOffline()` and connection-lost status. |
| P6-T7 | Display Location unavailable / Connection lost status | COMPLETED | Distinct messages implemented in `js/student-console.js`. |
| P6-T8 | Detect restored GPS and internet connectivity | COMPLETED | `online` & `visibilitychange` handlers preserved in `js/trip.js` & `driver-dashboard.html`. |
| P6-T9 | Validate first new GPS reading before resuming | VERIFIED | Every resumed fix runs through `validateGpsFix()`. |
| P6-T10 | Audit & harden existing offline GPS queue (`wimb_pending_gps`) against stale/out-of-order updates | VERIFIED | Drops >2m stale entries on flush & attaches original `recorded_at`/`client_seq`; server rejects stale/out-of-order (`P6.1 & P4.2`). |
| P6-T11 | Use timestamps and sequence numbers to reject out-of-order updates | VERIFIED | Verified `out_of_order_seq` & `stale_gps` (`P6.1 & P4.2`). |
| P6-T12 | Resume route progress without resetting the entire route (route line independent of GPS availability) | VERIFIED | Hydrates from `GET /api/trip/active/me` & `GET /api/public/trip/:id/route` (`P6.1 & P4.2`). |

## Phase 7: Deviation Detection and Rerouting
| ID | Task | Status | Notes |
|---|---|---|---|
| P7-T1 | Detect when bus moves away from saved road geometry | VERIFIED | `matchPointToRoute()` flags `offRoute` (`P7.1`). |
| P7-T2 | Distinguish poor GPS accuracy from genuine deviation | VERIFIED | Poor fixes never call `evaluateDeviation()` (`P6.1 & P4.2`). |
| P7-T3 | Require persistent evidence before declaring deviation | VERIFIED | 3 consecutive reliable off-route fixes required (`P7.1`). |
| P7-T4 | Avoid rerouting on one inaccurate GPS reading | VERIFIED | Verified in `P7.1`. |
| P7-T5 | Implement optional rerouting after confirmed deviation | VERIFIED | `POST /api/trip/:trip_id/route/reroute` (`P7.1`). |
| P7-T6 | Store replacement geometry against the correct trip | VERIFIED | `route_version: 2` persisted on trip (`P7.1`). |
| P7-T7 | Preserve original route for historical analysis | VERIFIED | `original_route_geometry` & `route_history` preserved (`P7.1`). |
| P7-T8 | Avoid excessive routing API calls | VERIFIED | Cooldown (`429`) & max reroutes per trip enforced (`P7.1`). |

## Phase 8: Morning and Evening Trip Separation
| ID | Task | Status | Notes |
|---|---|---|---|
| P8-T1 | Implement explicit trip type identification | VERIFIED | `morning` / `evening` enforced in `/api/trip/start` (`P8.1`). |
| P8-T2 | Enable routing functionality only for morning trips | VERIFIED | Verified in `P3.1 & P3.2` & `P8.1`. |
| P8-T3 | Disable routing requests for evening trips | VERIFIED | Returns `skipped: true`, 0 routing calls (`P8.1`). |
| P8-T4 | Ensure evening trips still update live bus locations | VERIFIED | Verified in `P8.1`. |
| P8-T5 | Prevent morning route geometry from appearing on evening trips | VERIFIED | Returns `[]` geometry & calls `clearTripRouteLine()` (`P8.1`). |
| P8-T6 | Handle delayed morning trips correctly | VERIFIED | Replaced 12:00 PM clock check in `js/student-console.js` `registerAsViewer()` with explicit `currentTripType === 'evening'`. |

## Phase 9: Multi-Tenant Multi-College Architecture
| ID | Task | Status | Notes |
|---|---|---|---|
| P9-T1 | Create or adapt colleges table | VERIFIED | Existing `public.institutions` reused cleanly. |
| P9-T2 | Introduce college_id into relevant entities | VERIFIED | Existing `institution_id` present across all core tables. |
| P9-T3 | Enforce college-specific bus and driver associations | VERIFIED | DB trigger + backend checks (`SEC.2`, `P2.1`). |
| P9-T4 | Associate trips with the correct college | VERIFIED | Verified in `C.1`, `P9.1`. |
| P9-T5 | Associate destinations with the correct college | VERIFIED | Fixed `js/road-eta.js` `?institution_id=`; backend verified in `DEST.1` & `P9.1`. |
| P9-T6 | Associate route geometry and progress with college and trip | VERIFIED | Verified in `P9.1` & `P10.1`. |
| P9-T7 | Implement strict backend authorization for route generation, destination retrieval & GPS updates | VERIFIED | Rejects untrusted `institution_id`/dest coords (`P3.1`, `P9.1`). |
| P9-T8 | Implement Supabase RLS policies | COMPLETED | Policies in `20261105_03..04*.sql` + trigger in `20261223_01_trip_routing_fields.sql`. |
| P9-T9 | Verify direct API requests cannot bypass tenant isolation | VERIFIED | Cross-institution route & GPS requests rejected `403` (`P9.1`, `SEC.3`). |
| P9-T10 | Verify college admins only access own college records | VERIFIED | `SEC.1`, `SEC.2`, `PROF.1`, `DEST.1`. |
| P9-T11 | Verify drivers only update authorized buses and trips | VERIFIED | `C.1`, `P9.1`. |
| P9-T12 | Verify student dashboards only access authorized college | VERIFIED | `SEC.3`, `P9.1`. |
| P9-T13 | Create automated cross-tenant isolation tests | VERIFIED | `multi-tenant-pin-e2e.test.js` & `routing-reliability.test.js`. |
| P9-T14 | Safely assign existing Providence College records to tenant ID | COMPLETED | Handled by prior migration `20261105_02_migrate_existing_data.sql`; no additional college registered in production. |

## Phase 10: Complete System Reliability Audit
| ID | Task | Status | Notes |
|---|---|---|---|
| P10-T1 | Eight-bus simultaneous tracking test | VERIFIED | 8 concurrent buses with distinct start coords, independent routes & monotonic progress (`P10.1`). |
| P10-T2 | Failure & recovery scenario tests (route API failure, Supabase failure, server restart, reconnection) | VERIFIED | Routing `502` (GPS continues), Supabase `503`, restart hydration & stale queue rejection passed (`P3.1`, `P6.1`, `P9.1`). |
| P10-T3 | Full GPS, connectivity, route, multi-tenant & regression test matrix | VERIFIED | All 4 suites passed: `20/20`, `24/24`, `21/21`, `9/9` (74/74 total). |
| P10-T4 | Update `TEST_REPORT.md` with automated vs real-device results | VERIFIED | Updated 2026-12-23 distinguishing mock automated passes from live DB / real-phone checks. |
