-- ============================================================================
-- WHERE IS MY BUS — MIGRATION 20261105_04: INSTITUTIONAL PIN MANAGEMENT,
-- COMPOSITE TENANT CONSTRAINTS, SESSION VERSIONING & STRENGTHENED RLS
-- ============================================================================
-- Safe to run multiple times (uses idempotent IF NOT EXISTS and DO $$ blocks).
-- ============================================================================

-- 0. ENSURE HELPER FUNCTIONS EXIST (In case 20261105_04 runs independently)
CREATE OR REPLACE FUNCTION public.jwt_institution_id()
RETURNS UUID AS $$
    SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb->>'institution_id', '')::UUID;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION public.jwt_is_super_admin()
RETURNS BOOLEAN AS $$
    SELECT COALESCE((current_setting('request.jwt.claims', true)::jsonb->>'role') = 'super_admin', false);
$$ LANGUAGE sql STABLE;

-- 1. INSTITUTIONAL PINS TABLE (8-10 DIGIT PIN, NEVER PLAINTEXT)
CREATE TABLE IF NOT EXISTS public.institution_pins (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institution_id UUID NOT NULL REFERENCES public.institutions(id) ON DELETE CASCADE,
    pin_lookup_hash TEXT UNIQUE NOT NULL CONSTRAINT check_pin_lookup_hash_format CHECK (pin_lookup_hash ~ '^[a-f0-9]{64}$'),
    pin_bcrypt_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by TEXT DEFAULT 'system'
);

-- Index: Ensure only one active PIN exists per institution
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_pin_per_institution 
    ON public.institution_pins (institution_id) 
    WHERE status = 'active';

-- Index: Fast unique lookup by blind index hash across all institutions
CREATE INDEX IF NOT EXISTS idx_institution_pins_lookup_status 
    ON public.institution_pins (pin_lookup_hash, status);

-- 2. ENABLE RLS ON INSTITUTION PINS (Never exposed directly to anon/public)
ALTER TABLE public.institution_pins ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS institution_pins_superadmin_manage ON public.institution_pins;
CREATE POLICY institution_pins_superadmin_manage ON public.institution_pins
    FOR ALL
    USING (
        COALESCE((current_setting('request.jwt.claims', true)::jsonb->>'role') = 'super_admin', false)
    );

-- 3. COMPOSITE UNIQUE CONSTRAINTS, TOKEN VERSIONING & TENANT COLUMNS
DO $$
DECLARE
    v_default_inst_id UUID := 'e1d4b680-1a2c-4f8a-9e3b-5a7c2d1e0f9b';
    v_con_name TEXT;
BEGIN
    -- Drivers: Drop any legacy single-column unique constraint on username
    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'drivers') THEN
        FOR v_con_name IN
            SELECT c.conname
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
            WHERE c.conrelid = 'public.drivers'::regclass
              AND c.contype = 'u'
              AND array_length(c.conkey, 1) = 1
              AND a.attname = 'username'
        LOOP
            EXECUTE format('ALTER TABLE public.drivers DROP CONSTRAINT IF EXISTS %I', v_con_name);
        END LOOP;

        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint 
            WHERE conname = 'drivers_institution_username_unique' AND conrelid = 'public.drivers'::regclass
        ) THEN
            ALTER TABLE public.drivers ADD CONSTRAINT drivers_institution_username_unique UNIQUE (institution_id, username);
        END IF;

        IF NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'drivers' AND column_name = 'token_version') THEN
            ALTER TABLE public.drivers ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;
        END IF;
    END IF;

    -- Admins: Drop any legacy single-column unique constraint on username
    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'admins') THEN
        FOR v_con_name IN
            SELECT c.conname
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
            WHERE c.conrelid = 'public.admins'::regclass
              AND c.contype = 'u'
              AND array_length(c.conkey, 1) = 1
              AND a.attname = 'username'
        LOOP
            EXECUTE format('ALTER TABLE public.admins DROP CONSTRAINT IF EXISTS %I', v_con_name);
        END LOOP;

        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint 
            WHERE conname = 'admins_institution_username_unique' AND conrelid = 'public.admins'::regclass
        ) THEN
            ALTER TABLE public.admins ADD CONSTRAINT admins_institution_username_unique UNIQUE (institution_id, username);
        END IF;

        IF NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'admins' AND column_name = 'token_version') THEN
            ALTER TABLE public.admins ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;
        END IF;
    END IF;

    -- Students & Faculty: Add institution_id if tables exist and backfill
    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'students') THEN
        IF NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'students' AND column_name = 'institution_id') THEN
            ALTER TABLE public.students ADD COLUMN institution_id UUID REFERENCES public.institutions(id) ON DELETE CASCADE;
            CREATE INDEX IF NOT EXISTS idx_students_institution ON public.students(institution_id);
        END IF;
        UPDATE public.students SET institution_id = v_default_inst_id WHERE institution_id IS NULL;
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'faculty') THEN
        IF NOT EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'faculty' AND column_name = 'institution_id') THEN
            ALTER TABLE public.faculty ADD COLUMN institution_id UUID REFERENCES public.institutions(id) ON DELETE CASCADE;
            CREATE INDEX IF NOT EXISTS idx_faculty_institution ON public.faculty(institution_id);
        END IF;
        UPDATE public.faculty SET institution_id = v_default_inst_id WHERE institution_id IS NULL;
    END IF;

    -- Authorized users: Replace any single-column unique email constraint with (institution_id, email)
    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'authorized_users') THEN
        FOR v_con_name IN
            SELECT c.conname
            FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
            WHERE c.conrelid = 'public.authorized_users'::regclass
              AND c.contype = 'u'
              AND array_length(c.conkey, 1) = 1
              AND a.attname = 'email'
        LOOP
            EXECUTE format('ALTER TABLE public.authorized_users DROP CONSTRAINT IF EXISTS %I', v_con_name);
        END LOOP;
        IF NOT EXISTS (
            SELECT 1 FROM pg_constraint 
            WHERE conname = 'authorized_users_institution_email_unique' AND conrelid = 'public.authorized_users'::regclass
        ) THEN
            ALTER TABLE public.authorized_users ADD CONSTRAINT authorized_users_institution_email_unique UNIQUE (institution_id, email);
        END IF;
    END IF;
END $$;

-- 4. REMOVE LEGACY PERMISSIVE POLICIES & ENFORCE STRICT TENANT RLS
DO $$
DECLARE
    v_tbl TEXT;
    v_pol RECORD;
    v_protected_tables TEXT[] := ARRAY[
        'admins', 'drivers', 'driver_sessions', 'driver_messages', 'admin_logs',
        'destinations', 'authorized_users', 'students', 'faculty',
        'buses', 'trips', 'current_bus_locations', 'bus_locations',
        'computed_locations', 'stop_arrivals', 'sos_alerts'
    ];
BEGIN
    FOREACH v_tbl IN ARRAY v_protected_tables LOOP
        IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = v_tbl) THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
            FOR v_pol IN
                SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = v_tbl
            LOOP
                EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_pol.policyname, v_tbl);
            END LOOP;
        END IF;
    END LOOP;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'admins') THEN
        CREATE POLICY admins_superadmin_only ON public.admins
            FOR ALL USING (public.jwt_is_super_admin());
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'drivers') THEN
        CREATE POLICY drivers_superadmin_only ON public.drivers
            FOR ALL USING (public.jwt_is_super_admin());
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'buses') THEN
        CREATE POLICY buses_tenant_select ON public.buses
            FOR SELECT USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
        CREATE POLICY buses_tenant_manage ON public.buses
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id() AND (current_setting('request.jwt.claims', true)::jsonb->>'role') = 'admin')
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'trips') THEN
        CREATE POLICY trips_tenant_access ON public.trips
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'current_bus_locations') THEN
        CREATE POLICY curr_bus_loc_tenant_access ON public.current_bus_locations
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'bus_locations') THEN
        CREATE POLICY bus_locations_tenant_access ON public.bus_locations
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'computed_locations') THEN
        CREATE POLICY computed_locations_tenant_access ON public.computed_locations
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'stop_arrivals') THEN
        CREATE POLICY stop_arrivals_tenant_access ON public.stop_arrivals
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'sos_alerts') THEN
        CREATE POLICY sos_alerts_tenant_access ON public.sos_alerts
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'driver_sessions') THEN
        CREATE POLICY driver_sessions_tenant_access ON public.driver_sessions
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'driver_messages') THEN
        CREATE POLICY driver_messages_tenant_access ON public.driver_messages
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'admin_logs') THEN
        CREATE POLICY admin_logs_tenant_access ON public.admin_logs
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id() AND (current_setting('request.jwt.claims', true)::jsonb->>'role') = 'admin')
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'destinations') THEN
        CREATE POLICY destinations_tenant_access ON public.destinations
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'authorized_users') THEN
        CREATE POLICY authorized_users_tenant_access ON public.authorized_users
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'students') THEN
        CREATE POLICY students_tenant_access ON public.students
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;

    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'faculty') THEN
        CREATE POLICY faculty_tenant_access ON public.faculty
            FOR ALL USING (
                public.jwt_is_super_admin() OR
                (institution_id IS NOT NULL AND institution_id = public.jwt_institution_id())
            );
    END IF;
END $$;

-- 5. SEED INITIAL INSTITUTIONAL PIN FOR PROVIDENCE COLLEGE OF ENGINEERING (PCE-001)
-- Default Seed PIN: 84729103 (8 digits)
DO $$
DECLARE
    v_pce_id UUID := 'e1d4b680-1a2c-4f8a-9e3b-5a7c2d1e0f9b';
    v_seed_lookup_hash TEXT := '7c0ed599cb9d0452f9e0315daf000fced7a526a89a10cbdce7a7df17cbfc836d';
    v_seed_bcrypt_hash TEXT := '$2b$10$fedJB.xmlymNbmFO4Bcv0e8dvHCQpiYUcsWrKdLDF3uyC.bwva.pG';
BEGIN
    IF EXISTS (SELECT 1 FROM public.institutions WHERE id = v_pce_id) THEN
        IF NOT EXISTS (SELECT 1 FROM public.institution_pins WHERE institution_id = v_pce_id AND status = 'active') THEN
            INSERT INTO public.institution_pins (
                institution_id,
                pin_lookup_hash,
                pin_bcrypt_hash,
                status,
                created_at,
                updated_at,
                updated_by
            ) VALUES (
                v_pce_id,
                v_seed_lookup_hash,
                v_seed_bcrypt_hash,
                'active',
                NOW(),
                NOW(),
                'system_bootstrap'
            )
            ON CONFLICT (pin_lookup_hash) DO NOTHING;
        END IF;
    END IF;
END $$;
