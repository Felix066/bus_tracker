-- ============================================================================
-- WHERE IS MY BUS — Phase 2 Safe Additive Migration
-- File: supabase/migrations/20261223_01_trip_routing_fields.sql
-- Purpose:
--   Add trip-scoped start coordinates, destination snapshot, road route
--   geometry/provider metadata, persisted route progress, deviation tracking,
--   reliable GPS state, and sequence/idempotency constraints while preserving
--   all existing data and reusing public.institutions (institution_id).
-- Safety: Non-destructive (ADD COLUMN IF NOT EXISTS, guarded constraints/indexes).
-- ============================================================================

-- 1. Extend public.trips with routing, progress, reliable GPS & idempotency fields
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'trips') THEN
        -- Starting GPS coordinates captured when a reliable fix arrives
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS start_lat DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS start_lng DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS start_accuracy DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS start_recorded_at TIMESTAMPTZ;

        -- Server-verified institution destination snapshot for this trip
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS destination_id INTEGER;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS dest_name TEXT;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS dest_lat DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS dest_lng DOUBLE PRECISION;

        -- Route geometry & provider-independent metadata
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_geometry JSONB;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS original_route_geometry JSONB;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_history JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_provider TEXT;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_status TEXT NOT NULL DEFAULT 'not_applicable';
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_generated_at TIMESTAMPTZ;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_error TEXT;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_attempts INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_version INTEGER NOT NULL DEFAULT 0;

        -- Persisted route progress (survives server restarts & reconnections)
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_progress_m DOUBLE PRECISION NOT NULL DEFAULT 0;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_total_m DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_progress_fraction DOUBLE PRECISION NOT NULL DEFAULT 0;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_segment_index INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS route_updated_at TIMESTAMPTZ;

        -- Route deviation detection & rerouting state
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS deviation_count INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS deviation_detected_at TIMESTAMPTZ;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS last_reroute_at TIMESTAMPTZ;

        -- Last reliable accepted GPS reading & monotonic sequence number
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS last_reliable_lat DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS last_reliable_lng DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS last_reliable_accuracy DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS last_reliable_speed_kmh DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS last_reliable_heading_deg DOUBLE PRECISION;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS last_reliable_at TIMESTAMPTZ;
        ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS last_seq BIGINT NOT NULL DEFAULT 0;

        -- Guarded CHECK constraints (idempotent)
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trips_route_status_check') THEN
            ALTER TABLE public.trips
                ADD CONSTRAINT trips_route_status_check
                CHECK (route_status IN ('not_applicable', 'pending_gps', 'generating', 'ready', 'failed'));
        END IF;

        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trips_start_coords_check') THEN
            ALTER TABLE public.trips
                ADD CONSTRAINT trips_start_coords_check
                CHECK (
                    (start_lat IS NULL OR (start_lat >= -90 AND start_lat <= 90))
                    AND (start_lng IS NULL OR (start_lng >= -180 AND start_lng <= 180))
                    AND (start_accuracy IS NULL OR start_accuracy >= 0)
                );
        END IF;

        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trips_dest_coords_check') THEN
            ALTER TABLE public.trips
                ADD CONSTRAINT trips_dest_coords_check
                CHECK (
                    (dest_lat IS NULL OR (dest_lat >= -90 AND dest_lat <= 90))
                    AND (dest_lng IS NULL OR (dest_lng >= -180 AND dest_lng <= 180))
                );
        END IF;

        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'trips_route_progress_check') THEN
            ALTER TABLE public.trips
                ADD CONSTRAINT trips_route_progress_check
                CHECK (
                    route_progress_m >= 0
                    AND route_progress_fraction >= 0
                    AND route_progress_fraction <= 1
                    AND route_segment_index >= 0
                    AND deviation_count >= 0
                    AND route_attempts >= 0
                    AND last_seq >= 0
                );
        END IF;

        -- Performance indexes
        CREATE INDEX IF NOT EXISTS idx_trips_inst_status ON public.trips(institution_id, status);
        CREATE INDEX IF NOT EXISTS idx_trips_inst_bus_status ON public.trips(institution_id, bus_id, status);

        -- Idempotency partial unique index: at most ONE active trip per (institution_id, bus_id)
        -- Only created if no duplicate active rows currently exist so migration never fails destructively.
        IF NOT EXISTS (
            SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_trips_one_active_per_bus'
        ) THEN
            IF NOT EXISTS (
                SELECT 1
                FROM public.trips
                WHERE status = 'active' AND institution_id IS NOT NULL
                GROUP BY institution_id, bus_id
                HAVING COUNT(*) > 1
            ) THEN
                CREATE UNIQUE INDEX idx_trips_one_active_per_bus
                    ON public.trips(institution_id, bus_id)
                    WHERE status = 'active' AND institution_id IS NOT NULL;
            ELSE
                RAISE NOTICE 'Skipped idx_trips_one_active_per_bus because duplicate active trips already exist. Clean duplicates first.';
            END IF;
        END IF;
    END IF;
END
$$;

-- 2. Extend public.current_bus_locations with accuracy & ordering metadata
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'current_bus_locations') THEN
        ALTER TABLE public.current_bus_locations ADD COLUMN IF NOT EXISTS accuracy_m DOUBLE PRECISION;
        ALTER TABLE public.current_bus_locations ADD COLUMN IF NOT EXISTS heading_deg DOUBLE PRECISION;
        ALTER TABLE public.current_bus_locations ADD COLUMN IF NOT EXISTS client_seq BIGINT;
        ALTER TABLE public.current_bus_locations ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ;
        ALTER TABLE public.current_bus_locations ADD COLUMN IF NOT EXISTS accuracy_tier TEXT;
        CREATE INDEX IF NOT EXISTS idx_curr_bus_loc_inst_bus ON public.current_bus_locations(institution_id, bus_id);
    END IF;
END
$$;

-- 3. Extend public.bus_locations (historical points) with accuracy & ordering metadata
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'bus_locations') THEN
        ALTER TABLE public.bus_locations ADD COLUMN IF NOT EXISTS accuracy_m DOUBLE PRECISION;
        ALTER TABLE public.bus_locations ADD COLUMN IF NOT EXISTS client_seq BIGINT;
        ALTER TABLE public.bus_locations ADD COLUMN IF NOT EXISTS recorded_at TIMESTAMPTZ;
        ALTER TABLE public.bus_locations ADD COLUMN IF NOT EXISTS accuracy_tier TEXT;
        ALTER TABLE public.bus_locations ADD COLUMN IF NOT EXISTS is_reliable BOOLEAN;
    END IF;
END
$$;

-- 4. Index public.destinations by (institution_id, updated_at DESC)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'destinations') THEN
        CREATE INDEX IF NOT EXISTS idx_destinations_inst_updated ON public.destinations(institution_id, updated_at DESC);
    END IF;
END
$$;

-- 5. Cross-institution integrity trigger on public.trips
--    Rejects INSERT/UPDATE if bus, driver, or destination belongs to a different institution.
CREATE OR REPLACE FUNCTION public.enforce_trip_tenant_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_bus_inst UUID;
    v_driver_inst UUID;
    v_dest_inst UUID;
BEGIN
    IF NEW.institution_id IS NOT NULL AND NEW.bus_id IS NOT NULL THEN
        SELECT institution_id INTO v_bus_inst FROM public.buses WHERE id = NEW.bus_id LIMIT 1;
        IF v_bus_inst IS NOT NULL AND v_bus_inst <> NEW.institution_id THEN
            RAISE EXCEPTION 'Cross-institution violation: bus % belongs to institution %, not %', NEW.bus_id, v_bus_inst, NEW.institution_id;
        END IF;
    END IF;

    IF NEW.institution_id IS NOT NULL AND NEW.driver_id IS NOT NULL THEN
        SELECT institution_id INTO v_driver_inst FROM public.drivers WHERE id = NEW.driver_id LIMIT 1;
        IF v_driver_inst IS NOT NULL AND v_driver_inst <> NEW.institution_id THEN
            RAISE EXCEPTION 'Cross-institution violation: driver % belongs to institution %, not %', NEW.driver_id, v_driver_inst, NEW.institution_id;
        END IF;
    END IF;

    IF NEW.institution_id IS NOT NULL AND NEW.destination_id IS NOT NULL THEN
        SELECT institution_id INTO v_dest_inst FROM public.destinations WHERE id = NEW.destination_id LIMIT 1;
        IF v_dest_inst IS NOT NULL AND v_dest_inst <> NEW.institution_id THEN
            RAISE EXCEPTION 'Cross-institution violation: destination % belongs to institution %, not %', NEW.destination_id, v_dest_inst, NEW.institution_id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'trips') THEN
        DROP TRIGGER IF EXISTS trg_enforce_trip_tenant_integrity ON public.trips;
        CREATE TRIGGER trg_enforce_trip_tenant_integrity
            BEFORE INSERT OR UPDATE ON public.trips
            FOR EACH ROW
            EXECUTE FUNCTION public.enforce_trip_tenant_integrity();
    END IF;
END
$$;
