-- Run ONCE on a fresh Neon database, BEFORE restoring data or applying
-- supabase/migrations/*.sql.
--
-- The migrations were written for Supabase and reference three platform
-- roles (anon, authenticated, service_role) in GRANT/REVOKE statements, and
-- insert bucket rows into storage.buckets. Creating the roles and a stub
-- storage.buckets table lets every migration and verify_*.sql script run
-- unchanged on plain PostgreSQL — the same shim scripts/test-pg-embedded.ts
-- has always used. The roles are NOLOGIN: nothing connects as them. The app
-- connects as the Neon database owner, which owns the tables and therefore
-- bypasses RLS just like Supabase's service role did.

do $$
begin
  if not exists (select from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select from pg_roles where rolname = 'service_role') then
    create role service_role nologin;
  end if;
  -- Cosmetic parity with Supabase; nothing logs in as service_role, so it is
  -- fine if the connecting role may not grant BYPASSRLS.
  begin
    alter role service_role bypassrls;
  exception when insufficient_privilege then
    raise notice 'service_role left without BYPASSRLS (not needed by the app)';
  end;
end $$;

create schema if not exists storage;
create table if not exists storage.buckets (
  id     text primary key,
  name   text not null,
  public boolean not null default false
);

-- Timestamps are serialised by to_json using the session time zone. Supabase
-- ran in UTC; keep Neon identical so API responses do not change.
do $$ begin
  execute format('alter database %I set timezone to %L', current_database(), 'UTC');
end $$;
