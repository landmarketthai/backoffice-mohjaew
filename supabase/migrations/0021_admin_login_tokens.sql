-- 0021: single-use admin magic-link tokens (replaces Supabase Auth).
--
-- Only the SHA-256 hash of each emailed token is stored. A token is consumed
-- atomically by /auth/callback (UPDATE ... WHERE used_at IS NULL AND
-- expires_at > now()), so a link works once and only for 15 minutes.
-- Server-only like every other table: RLS on with no policies, no grants to
-- anon/authenticated.

create table if not exists public.admin_login_tokens (
  token_hash  text        primary key,
  email       text        not null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create index if not exists admin_login_tokens_expires_idx
  on public.admin_login_tokens (expires_at);

alter table public.admin_login_tokens enable row level security;
revoke all on table public.admin_login_tokens from anon, authenticated;
grant all on table public.admin_login_tokens to service_role;
