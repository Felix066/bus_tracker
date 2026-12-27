-- ============================================================================
-- WHERE IS MY BUS — MIGRATION 20261226_01:
-- MULTI-INSTITUTION DATA MANAGEMENT, ANALYTICS, AI TRAINING & PREDICTIONS
-- ============================================================================
-- Safe, non-destructive, idempotent migration (IF NOT EXISTS / DO $$ guards).
-- Reuses existing public.institutions (institution_id).
-- Does NOT drop or overwrite any existing tables or records.
-- Schema Version: 2026.12.26-v1
-- ============================================================================

-- 0. Ensure JWT helper functions exist
CREATE OR REPLACE FUNCTION public.jwt_institution_id()
RETURNS UUID AS $$
    SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb->>'institution_id', '')::UUID;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION public.jwt_is_super_admin()
RETURNS BOOLEAN AS $$
    SELECT COALESCE((current_setting('request.jwt.claims', true)::jsonb->>'role') = 'super_admin', false);
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION public.jwt_role()
RETURNS TEXT AS $$
    SELECT COALESCE(current_setting('request.jwt.claims', true)::jsonb->>'role', '');
$$ LANGUAGE sql STABLE;

-- 1. Support supervisor & admin roles on existing admins table (additive only)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'admins') THEN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'admins' AND column_name = 'role_scope') THEN
            ALTER TABLE public.admins ADD COLUMN role_scope TEXT NOT NULL DEFAULT 'admin'
                CHECK (role_scope IN ('admin', 'supervisor'));
        END IF;
    END IF;
END $$;

-- 2. Institution Subscriptions / Service Plans (Platform Admin managed)
CREATE TABLE IF NOT EXISTS public.institution_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institution_id UUID UNIQUE NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    plan_name TEXT NOT NULL DEFAULT 'standard' CHECK (plan_name IN ('starter', 'standard', 'enterprise', 'trial')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'trialing', 'past_due', 'suspended', 'cancelled')),
    max_buses INTEGER NOT NULL DEFAULT 25 CHECK (max_buses > 0),
    ai_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    data_retention_days INTEGER NOT NULL DEFAULT 365 CHECK (data_retention_days >= 7),
    billing_email TEXT,
    renew_at TIMESTAMPTZ,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed default subscription rows for existing institutions safely
INSERT INTO public.institution_subscriptions (institution_id, plan_name, status)
SELECT id, 'standard', 'active' FROM public.institutions
ON CONFLICT (institution_id) DO NOTHING;

-- 3. Ensure unique composite anchor on buses(institution_id, id) & trips(institution_id, id) where possible
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'buses') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conname = 'buses_institution_id_pair_unique' AND conrelid = 'public.buses'::regclass
        ) THEN
            BEGIN
                ALTER TABLE public.buses ADD CONSTRAINT buses_institution_id_pair_unique UNIQUE (institution_id, id);
            EXCEPTION WHEN others THEN
                RAISE NOTICE 'Skipped buses_institution_id_pair_unique: %', SQLERRM;
            END;
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'trips') THEN
        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conname = 'trips_institution_id_pair_unique' AND conrelid = 'public.trips'::regclass
        ) THEN
            BEGIN
                ALTER TABLE public.trips ADD CONSTRAINT trips_institution_id_pair_unique UNIQUE (institution_id, id);
            EXCEPTION WHEN others THEN
                RAISE NOTICE 'Skipped trips_institution_id_pair_unique: %', SQLERRM;
            END;
        END IF;
    END IF;
END $$;

-- 4. Routes table (institution-isolated; safely upgrades legacy table if present)
CREATE TABLE IF NOT EXISTS public.routes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institution_id UUID REFERENCES public.institutions(id) ON DELETE CASCADE,
    bus_id TEXT,
    route_code TEXT,
    route_name TEXT NOT NULL DEFAULT 'Unnamed Route',
    trip_direction TEXT NOT NULL DEFAULT 'morning' CHECK (trip_direction IN ('morning', 'evening', 'bidirectional')),
    origin_name TEXT,
    origin_lat DOUBLE PRECISION CHECK (origin_lat IS NULL OR (origin_lat >= -90 AND origin_lat <= 90)),
    origin_lng DOUBLE PRECISION CHECK (origin_lng IS NULL OR (origin_lng >= -180 AND origin_lng <= 180)),
    destination_name TEXT,
    dest_lat DOUBLE PRECISION CHECK (dest_lat IS NULL OR (dest_lat >= -90 AND dest_lat <= 90)),
    dest_lng DOUBLE PRECISION CHECK (dest_lng IS NULL OR (dest_lng >= -180 AND dest_lng <= 180)),
    distance_m DOUBLE PRECISION CHECK (distance_m IS NULL OR distance_m >= 0),
    geometry_json JSONB,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'archived')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    v_default_inst_id UUID := 'e1d4b680-1a2c-4f8a-9e3b-5a7c2d1e0f9b';
BEGIN
    -- Upgrade pre-existing legacy public.routes table if missing columns
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'institution_id') THEN
        ALTER TABLE public.routes ADD COLUMN institution_id UUID REFERENCES public.institutions(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'bus_id') THEN
        ALTER TABLE public.routes ADD COLUMN bus_id TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'route_code') THEN
        ALTER TABLE public.routes ADD COLUMN route_code TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'route_name') THEN
        ALTER TABLE public.routes ADD COLUMN route_name TEXT NOT NULL DEFAULT 'Unnamed Route';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'trip_direction') THEN
        ALTER TABLE public.routes ADD COLUMN trip_direction TEXT NOT NULL DEFAULT 'morning';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'origin_name') THEN
        ALTER TABLE public.routes ADD COLUMN origin_name TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'origin_lat') THEN
        ALTER TABLE public.routes ADD COLUMN origin_lat DOUBLE PRECISION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'origin_lng') THEN
        ALTER TABLE public.routes ADD COLUMN origin_lng DOUBLE PRECISION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'destination_name') THEN
        ALTER TABLE public.routes ADD COLUMN destination_name TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'dest_lat') THEN
        ALTER TABLE public.routes ADD COLUMN dest_lat DOUBLE PRECISION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'dest_lng') THEN
        ALTER TABLE public.routes ADD COLUMN dest_lng DOUBLE PRECISION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'distance_m') THEN
        ALTER TABLE public.routes ADD COLUMN distance_m DOUBLE PRECISION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'geometry_json') THEN
        ALTER TABLE public.routes ADD COLUMN geometry_json JSONB;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'status') THEN
        ALTER TABLE public.routes ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'routes' AND column_name = 'updated_at') THEN
        ALTER TABLE public.routes ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    END IF;

    -- Backfill any legacy rows with NULL institution_id if default institution exists
    IF EXISTS (SELECT 1 FROM public.institutions WHERE id = v_default_inst_id) THEN
        EXECUTE format('UPDATE public.routes SET institution_id = %L WHERE institution_id IS NULL', v_default_inst_id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'routes_institution_id_pair_unique' AND conrelid = 'public.routes'::regclass
    ) THEN
        BEGIN
            ALTER TABLE public.routes ADD CONSTRAINT routes_institution_id_pair_unique UNIQUE (institution_id, id);
        EXCEPTION WHEN others THEN
            RAISE NOTICE 'Skipped routes_institution_id_pair_unique: %', SQLERRM;
        END;
    END IF;

    CREATE INDEX IF NOT EXISTS idx_routes_institution ON public.routes(institution_id);
    CREATE INDEX IF NOT EXISTS idx_routes_inst_bus ON public.routes(institution_id, bus_id);
END $$;

-- 5. Route Stops table (composite FK prevents referencing another institution's route)
CREATE TABLE IF NOT EXISTS public.route_stops (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institution_id UUID REFERENCES public.institutions(id) ON DELETE CASCADE,
    route_id UUID NOT NULL,
    stop_name TEXT NOT NULL,
    stop_order INTEGER NOT NULL CHECK (stop_order >= 0),
    latitude DOUBLE PRECISION NOT NULL CHECK (latitude >= -90 AND latitude <= 90),
    longitude DOUBLE PRECISION NOT NULL CHECK (longitude >= -180 AND longitude <= 180),
    scheduled_time TEXT,
    geofence_radius_m DOUBLE PRECISION NOT NULL DEFAULT 60 CHECK (geofence_radius_m > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
    v_default_inst_id UUID := 'e1d4b680-1a2c-4f8a-9e3b-5a7c2d1e0f9b';
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'route_stops' AND column_name = 'institution_id') THEN
        ALTER TABLE public.route_stops ADD COLUMN institution_id UUID REFERENCES public.institutions(id) ON DELETE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'route_stops' AND column_name = 'route_id') THEN
        ALTER TABLE public.route_stops ADD COLUMN route_id UUID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'route_stops' AND column_name = 'stop_name') THEN
        ALTER TABLE public.route_stops ADD COLUMN stop_name TEXT NOT NULL DEFAULT 'Stop';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'route_stops' AND column_name = 'stop_order') THEN
        ALTER TABLE public.route_stops ADD COLUMN stop_order INTEGER NOT NULL DEFAULT 0;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'route_stops' AND column_name = 'latitude') THEN
        ALTER TABLE public.route_stops ADD COLUMN latitude DOUBLE PRECISION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'route_stops' AND column_name = 'longitude') THEN
        ALTER TABLE public.route_stops ADD COLUMN longitude DOUBLE PRECISION;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'route_stops' AND column_name = 'scheduled_time') THEN
        ALTER TABLE public.route_stops ADD COLUMN scheduled_time TEXT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'route_stops' AND column_name = 'geofence_radius_m') THEN
        ALTER TABLE public.route_stops ADD COLUMN geofence_radius_m DOUBLE PRECISION NOT NULL DEFAULT 60;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'route_stops' AND column_name = 'updated_at') THEN
        ALTER TABLE public.route_stops ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    END IF;

    IF EXISTS (SELECT 1 FROM public.institutions WHERE id = v_default_inst_id) THEN
        EXECUTE format('UPDATE public.route_stops SET institution_id = %L WHERE institution_id IS NULL', v_default_inst_id);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'route_stops_route_tenant_fk' AND conrelid = 'public.route_stops'::regclass
    ) THEN
        BEGIN
            ALTER TABLE public.route_stops
                ADD CONSTRAINT route_stops_route_tenant_fk
                FOREIGN KEY (institution_id, route_id) REFERENCES public.routes(institution_id, id) ON DELETE CASCADE;
        EXCEPTION WHEN others THEN
            RAISE NOTICE 'Skipped route_stops_route_tenant_fk: %', SQLERRM;
        END;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'route_stops_order_unique' AND conrelid = 'public.route_stops'::regclass
    ) THEN
        BEGIN
            ALTER TABLE public.route_stops
                ADD CONSTRAINT route_stops_order_unique UNIQUE (institution_id, route_id, stop_order);
        EXCEPTION WHEN others THEN
            RAISE NOTICE 'Skipped route_stops_order_unique: %', SQLERRM;
        END;
    END IF;

    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_route_stops_inst_route ON public.route_stops(institution_id, route_id, stop_order)';
END $$;

-- 6. Ensure stop_arrivals has institution_id & optional route_id / stop_id / scheduled_time
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'stop_arrivals') THEN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stop_arrivals' AND column_name = 'institution_id') THEN
            ALTER TABLE public.stop_arrivals ADD COLUMN institution_id UUID REFERENCES public.institutions(id) ON DELETE CASCADE;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stop_arrivals' AND column_name = 'route_id') THEN
            ALTER TABLE public.stop_arrivals ADD COLUMN route_id UUID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stop_arrivals' AND column_name = 'stop_id') THEN
            ALTER TABLE public.stop_arrivals ADD COLUMN stop_id UUID;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stop_arrivals' AND column_name = 'arrived_at') THEN
            ALTER TABLE public.stop_arrivals ADD COLUMN arrived_at TIMESTAMPTZ DEFAULT NOW();
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stop_arrivals' AND column_name = 'delay_minutes') THEN
            ALTER TABLE public.stop_arrivals ADD COLUMN delay_minutes DOUBLE PRECISION;
        END IF;
        -- Dynamic SQL avoids compile-time 42703 if institution_id was just added above
        EXECUTE $sql$
            UPDATE public.stop_arrivals sa
            SET institution_id = t.institution_id
            FROM public.trips t
            WHERE sa.trip_id = t.id AND sa.institution_id IS NULL AND t.institution_id IS NOT NULL
        $sql$;
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_stop_arrivals_inst_trip ON public.stop_arrivals(institution_id, trip_id)';
    END IF;
END $$;

-- 7. GPS Tracking History (institution-isolated, ML-ready, safe archival/deletion target)
CREATE TABLE IF NOT EXISTS public.gps_tracking_history (
    id BIGSERIAL PRIMARY KEY,
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    trip_id UUID NOT NULL,
    bus_id TEXT NOT NULL,
    driver_id UUID,
    route_id UUID,
    latitude DOUBLE PRECISION NOT NULL CHECK (latitude >= -90 AND latitude <= 90),
    longitude DOUBLE PRECISION NOT NULL CHECK (longitude >= -180 AND longitude <= 180),
    speed_kmh DOUBLE PRECISION DEFAULT 0 CHECK (speed_kmh >= 0),
    accuracy_m DOUBLE PRECISION CHECK (accuracy_m IS NULL OR accuracy_m >= 0),
    accuracy_tier TEXT,
    heading_deg DOUBLE PRECISION,
    client_seq BIGINT,
    is_reliable BOOLEAN NOT NULL DEFAULT TRUE,
    is_anomaly BOOLEAN NOT NULL DEFAULT FALSE,
    anomaly_reason TEXT,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_gps_hist_inst_recorded ON public.gps_tracking_history(institution_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_gps_hist_inst_trip ON public.gps_tracking_history(institution_id, trip_id, recorded_at);
CREATE INDEX IF NOT EXISTS idx_gps_hist_inst_bus ON public.gps_tracking_history(institution_id, bus_id, recorded_at DESC);

-- 8. Trip Analytics (preserved even when historical GPS points are safely deleted)
CREATE TABLE IF NOT EXISTS public.trip_analytics (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    trip_id UUID NOT NULL,
    bus_id TEXT NOT NULL,
    route_id UUID,
    driver_id UUID,
    trip_type TEXT NOT NULL DEFAULT 'morning' CHECK (trip_type IN ('morning', 'evening')),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    duration_seconds INTEGER NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
    distance_m DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (distance_m >= 0),
    gps_points_count INTEGER NOT NULL DEFAULT 0 CHECK (gps_points_count >= 0),
    reliable_points_count INTEGER NOT NULL DEFAULT 0 CHECK (reliable_points_count >= 0),
    anomaly_count INTEGER NOT NULL DEFAULT 0 CHECK (anomaly_count >= 0),
    deviation_count INTEGER NOT NULL DEFAULT 0 CHECK (deviation_count >= 0),
    avg_speed_kmh DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (avg_speed_kmh >= 0),
    max_speed_kmh DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (max_speed_kmh >= 0),
    delay_minutes DOUBLE PRECISION,
    stop_arrivals_count INTEGER NOT NULL DEFAULT 0 CHECK (stop_arrivals_count >= 0),
    summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT trip_analytics_inst_trip_unique UNIQUE (institution_id, trip_id)
);

CREATE INDEX IF NOT EXISTS idx_trip_analytics_inst_started ON public.trip_analytics(institution_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_trip_analytics_inst_route ON public.trip_analytics(institution_id, route_id);

-- 9. Institution-Specific AI Models Registry
CREATE TABLE IF NOT EXISTS public.ai_models (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    model_identifier TEXT NOT NULL,
    model_type TEXT NOT NULL CHECK (model_type IN ('eta', 'delay', 'deviation', 'anomaly', 'stop_arrival')),
    model_version INTEGER NOT NULL DEFAULT 1 CHECK (model_version >= 1),
    status TEXT NOT NULL DEFAULT 'fallback_active' CHECK (status IN ('insufficient_data', 'fallback_active', 'training', 'ready', 'archived')),
    training_samples INTEGER NOT NULL DEFAULT 0 CHECK (training_samples >= 0),
    min_samples_required INTEGER NOT NULL DEFAULT 20 CHECK (min_samples_required >= 1),
    dataset_version TEXT,
    allow_global_sharing BOOLEAN NOT NULL DEFAULT FALSE,
    parameters_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    trained_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT ai_models_inst_type_version_unique UNIQUE (institution_id, model_type, model_version)
);

CREATE INDEX IF NOT EXISTS idx_ai_models_inst_type ON public.ai_models(institution_id, model_type, status);

-- 10. Institution-Specific AI Predictions & Transport Reports
CREATE TABLE IF NOT EXISTS public.ai_predictions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    model_id UUID REFERENCES public.ai_models(id) ON DELETE SET NULL,
    model_identifier TEXT NOT NULL,
    model_version INTEGER NOT NULL DEFAULT 1,
    prediction_type TEXT NOT NULL CHECK (prediction_type IN ('eta', 'delay', 'deviation', 'anomaly', 'stop_arrival', 'report')),
    bus_id TEXT,
    route_id UUID,
    trip_id UUID,
    stop_id UUID,
    method TEXT NOT NULL DEFAULT 'conventional_fallback' CHECK (method IN ('conventional_fallback', 'institution_model')),
    confidence DOUBLE PRECISION CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
    predicted_value_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_predictions_inst_created ON public.ai_predictions(institution_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_predictions_inst_type ON public.ai_predictions(institution_id, prediction_type);
CREATE INDEX IF NOT EXISTS idx_ai_predictions_inst_trip ON public.ai_predictions(institution_id, trip_id);

-- 11. Data Export & Safe Deletion Audit Logs
CREATE TABLE IF NOT EXISTS public.data_export_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    exported_by TEXT NOT NULL,
    export_type TEXT NOT NULL,
    format TEXT NOT NULL CHECK (format IN ('csv', 'xlsx', 'zip')),
    date_from TIMESTAMPTZ,
    date_to TIMESTAMPTZ,
    row_counts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    checksum_sha256 TEXT NOT NULL,
    dataset_version TEXT NOT NULL,
    verified_for_delete BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_data_export_logs_inst ON public.data_export_logs(institution_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.data_deletion_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    deleted_by TEXT NOT NULL,
    export_log_id UUID NOT NULL REFERENCES public.data_export_logs(id) ON DELETE RESTRICT,
    date_from TIMESTAMPTZ,
    date_to TIMESTAMPTZ,
    deleted_gps_count INTEGER NOT NULL DEFAULT 0 CHECK (deleted_gps_count >= 0),
    preserved_trips_count INTEGER NOT NULL DEFAULT 0 CHECK (preserved_trips_count >= 0),
    preserved_analytics_count INTEGER NOT NULL DEFAULT 0 CHECK (preserved_analytics_count >= 0),
    preserved_stop_arrivals_count INTEGER NOT NULL DEFAULT 0 CHECK (preserved_stop_arrivals_count >= 0),
    status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'failed')),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_data_deletion_logs_inst ON public.data_deletion_logs(institution_id, created_at DESC);

-- 12. Cross-institution Integrity Triggers (prevents referencing another college's bus, route, or trip)
CREATE OR REPLACE FUNCTION public.enforce_ai_record_tenant_integrity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    v_trip_inst UUID;
    v_route_inst UUID;
    v_bus_inst UUID;
BEGIN
    IF NEW.institution_id IS NULL THEN
        RAISE EXCEPTION 'institution_id is required on %', TG_TABLE_NAME;
    END IF;

    IF (to_jsonb(NEW) ? 'trip_id') AND NEW.trip_id IS NOT NULL THEN
        SELECT institution_id INTO v_trip_inst FROM public.trips WHERE id = NEW.trip_id LIMIT 1;
        IF v_trip_inst IS NOT NULL AND v_trip_inst <> NEW.institution_id THEN
            RAISE EXCEPTION 'Cross-institution violation in %: trip % belongs to %, not %', TG_TABLE_NAME, NEW.trip_id, v_trip_inst, NEW.institution_id;
        END IF;
    END IF;

    IF (to_jsonb(NEW) ? 'route_id') AND NEW.route_id IS NOT NULL THEN
        SELECT institution_id INTO v_route_inst FROM public.routes WHERE id = NEW.route_id LIMIT 1;
        IF v_route_inst IS NOT NULL AND v_route_inst <> NEW.institution_id THEN
            RAISE EXCEPTION 'Cross-institution violation in %: route % belongs to %, not %', TG_TABLE_NAME, NEW.route_id, v_route_inst, NEW.institution_id;
        END IF;
    END IF;

    IF (to_jsonb(NEW) ? 'bus_id') AND NEW.bus_id IS NOT NULL THEN
        SELECT institution_id INTO v_bus_inst FROM public.buses WHERE id = NEW.bus_id LIMIT 1;
        IF v_bus_inst IS NOT NULL AND v_bus_inst <> NEW.institution_id THEN
            RAISE EXCEPTION 'Cross-institution violation in %: bus % belongs to %, not %', TG_TABLE_NAME, NEW.bus_id, v_bus_inst, NEW.institution_id;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DO $$
DECLARE
    v_tbl TEXT;
    v_trg_tables TEXT[] := ARRAY['gps_tracking_history', 'trip_analytics', 'ai_predictions', 'routes'];
BEGIN
    FOREACH v_tbl IN ARRAY v_trg_tables LOOP
        EXECUTE format('DROP TRIGGER IF EXISTS trg_tenant_integrity_%I ON public.%I', v_tbl, v_tbl);
        EXECUTE format(
            'CREATE TRIGGER trg_tenant_integrity_%I BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.enforce_ai_record_tenant_integrity()',
            v_tbl, v_tbl
        );
    END LOOP;
END $$;

-- 13. Transactional Safe GPS Deletion RPC (backup-verified, active-trip safe)
CREATE OR REPLACE FUNCTION public.safe_archive_delete_institution_gps(
    p_institution_id UUID,
    p_admin_username TEXT,
    p_export_log_id UUID,
    p_date_from TIMESTAMPTZ DEFAULT NULL,
    p_date_to TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_export RECORD;
    v_deleted_count INTEGER := 0;
    v_preserved_trips INTEGER := 0;
    v_preserved_analytics INTEGER := 0;
    v_preserved_arrivals INTEGER := 0;
    v_deletion_id UUID;
BEGIN
    SELECT * INTO v_export
    FROM public.data_export_logs
    WHERE id = p_export_log_id
      AND institution_id = p_institution_id
      AND verified_for_delete = TRUE
      AND export_type IN ('full_dataset_zip', 'gps_tracking_history');

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Valid verified GPS/ZIP backup export log not found for this institution.';
    END IF;

    -- Delete ONLY completed/non-active trip GPS history inside this institution & date range
    DELETE FROM public.gps_tracking_history g
    WHERE g.institution_id = p_institution_id
      AND (p_date_from IS NULL OR g.recorded_at >= p_date_from)
      AND (p_date_to IS NULL OR g.recorded_at <= p_date_to)
      AND NOT EXISTS (
          SELECT 1 FROM public.trips t
          WHERE t.id = g.trip_id
            AND t.institution_id = p_institution_id
            AND t.status = 'active'
      );

    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;

    SELECT COUNT(*) INTO v_preserved_trips FROM public.trips WHERE institution_id = p_institution_id;
    SELECT COUNT(*) INTO v_preserved_analytics FROM public.trip_analytics WHERE institution_id = p_institution_id;
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'stop_arrivals') THEN
        SELECT COUNT(*) INTO v_preserved_arrivals FROM public.stop_arrivals WHERE institution_id = p_institution_id;
    END IF;

    INSERT INTO public.data_deletion_logs (
        institution_id, deleted_by, export_log_id, date_from, date_to,
        deleted_gps_count, preserved_trips_count, preserved_analytics_count,
        preserved_stop_arrivals_count, status, notes
    ) VALUES (
        p_institution_id, p_admin_username, p_export_log_id, p_date_from, p_date_to,
        v_deleted_count, v_preserved_trips, v_preserved_analytics,
        v_preserved_arrivals, 'completed', 'Backup-verified safe historical GPS cleanup'
    ) RETURNING id INTO v_deletion_id;

    RETURN jsonb_build_object(
        'deletion_log_id', v_deletion_id,
        'deleted_gps_count', v_deleted_count,
        'preserved_trips_count', v_preserved_trips,
        'preserved_analytics_count', v_preserved_analytics,
        'preserved_stop_arrivals_count', v_preserved_arrivals
    );
END;
$$;

REVOKE ALL ON FUNCTION public.safe_archive_delete_institution_gps(UUID, TEXT, UUID, TIMESTAMPTZ, TIMESTAMPTZ) FROM PUBLIC;

-- 14. Strict Row Level Security (RLS) on all new tables
--   - AI datasets, analytics, models, predictions & export/deletion logs are
--     STRICTLY Super Admin only (not accessible to College Admins directly).
--   - Operational routes & route_stops stay scoped per institution_id.
DO $$
DECLARE
    v_tbl TEXT;
    v_ops_tables TEXT[] := ARRAY['routes', 'route_stops'];
    v_ai_tables TEXT[] := ARRAY[
        'gps_tracking_history', 'trip_analytics',
        'ai_models', 'ai_predictions', 'data_export_logs', 'data_deletion_logs'
    ];
BEGIN
    FOREACH v_tbl IN ARRAY v_ops_tables LOOP
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'institution_id') THEN
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN institution_id UUID REFERENCES public.institutions(id) ON DELETE CASCADE', v_tbl);
        END IF;
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_tbl || '_tenant_isolation', v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR ALL USING (public.jwt_is_super_admin() OR (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())) WITH CHECK (public.jwt_is_super_admin() OR (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id()))',
            v_tbl || '_tenant_isolation', v_tbl
        );
    END LOOP;

    FOREACH v_tbl IN ARRAY v_ai_tables LOOP
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'institution_id') THEN
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN institution_id UUID REFERENCES public.institutions(id) ON DELETE CASCADE', v_tbl);
        END IF;
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_tbl || '_tenant_isolation', v_tbl);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_tbl || '_superadmin_only', v_tbl);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR ALL USING (public.jwt_is_super_admin()) WITH CHECK (public.jwt_is_super_admin())',
            v_tbl || '_superadmin_only', v_tbl
        );
    END LOOP;
END $$;

ALTER TABLE public.institution_subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS institution_subscriptions_read ON public.institution_subscriptions;
CREATE POLICY institution_subscriptions_read ON public.institution_subscriptions
    FOR SELECT USING (
        public.jwt_is_super_admin() OR
        (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
    );
DROP POLICY IF EXISTS institution_subscriptions_superadmin_write ON public.institution_subscriptions;
CREATE POLICY institution_subscriptions_superadmin_write ON public.institution_subscriptions
    FOR ALL USING (public.jwt_is_super_admin());
