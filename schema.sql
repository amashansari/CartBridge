-- ==============================================================================
-- CartBridge Admin & Multi-Store Management Database Schema (Supabase PostgreSQL)
-- ==============================================================================

-- 1. Admins Table
CREATE TABLE IF NOT EXISTS public.admins (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT 'Administrator',
    role TEXT NOT NULL DEFAULT 'admin',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Users Table (Merchants / Store Owners)
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    phone TEXT,
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Stores Table (Connected Storefronts across Shopify, Custom Next.js, WordPress)
CREATE TABLE IF NOT EXISTS public.stores (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
    platform TEXT NOT NULL DEFAULT 'shopify' CHECK (platform IN ('shopify', 'custom', 'wordpress')),
    store_name TEXT NOT NULL,
    shopify_domain TEXT UNIQUE NOT NULL,
    source_url TEXT NOT NULL,
    public_server_url TEXT NOT NULL DEFAULT '',
    store_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'enabled' CHECK (status IN ('enabled', 'disabled')),
    details JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Backward-compatible migration for existing databases
ALTER TABLE public.stores
    ADD COLUMN IF NOT EXISTS platform TEXT NOT NULL DEFAULT 'shopify';

ALTER TABLE public.stores
    ADD COLUMN IF NOT EXISTS public_server_url TEXT NOT NULL DEFAULT '';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'stores_platform_check'
    ) THEN
        ALTER TABLE public.stores
            ADD CONSTRAINT stores_platform_check CHECK (platform IN ('shopify', 'custom', 'wordpress'));
    END IF;
END $$;

-- 4. Revoked Keys Table (Permanently Disabled Store Keys)
CREATE TABLE IF NOT EXISTS public.revoked_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    key_hash TEXT UNIQUE NOT NULL,
    shopify_domain TEXT,
    store_name TEXT,
    revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Application Settings Table (Persisted Global Configuration e.g. Public CartBridge Server URL)
CREATE TABLE IF NOT EXISTS public.app_settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_stores_shopify_domain ON public.stores (shopify_domain);
CREATE INDEX IF NOT EXISTS idx_stores_platform ON public.stores (platform);
CREATE INDEX IF NOT EXISTS idx_stores_status ON public.stores (status);
CREATE INDEX IF NOT EXISTS idx_stores_user_id ON public.stores (user_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON public.users (email);
CREATE INDEX IF NOT EXISTS idx_revoked_keys_key_hash ON public.revoked_keys (key_hash);

-- Enable Row Level Security (RLS)
ALTER TABLE public.admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.revoked_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;

-- Service Role policies (allows full access to our backend using the secret service_role key)
DROP POLICY IF EXISTS "Service role full access on admins" ON public.admins;
CREATE POLICY "Service role full access on admins" ON public.admins FOR ALL USING (true);

DROP POLICY IF EXISTS "Service role full access on users" ON public.users;
CREATE POLICY "Service role full access on users" ON public.users FOR ALL USING (true);

DROP POLICY IF EXISTS "Service role full access on stores" ON public.stores;
CREATE POLICY "Service role full access on stores" ON public.stores FOR ALL USING (true);

DROP POLICY IF EXISTS "Service role full access on revoked_keys" ON public.revoked_keys;
CREATE POLICY "Service role full access on revoked_keys" ON public.revoked_keys FOR ALL USING (true);

DROP POLICY IF EXISTS "Service role full access on app_settings" ON public.app_settings;
CREATE POLICY "Service role full access on app_settings" ON public.app_settings FOR ALL USING (true);

-- Explicitly Grant Privileges to Supabase API Roles (service_role, anon, authenticated)
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL ROUTINES IN SCHEMA public TO anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON ROUTINES TO anon, authenticated, service_role;
