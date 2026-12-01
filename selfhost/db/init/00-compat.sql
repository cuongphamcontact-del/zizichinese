-- =====================================================================
-- Lớp tương thích Supabase cho Postgres tự host (chạy TRƯỚC schema.sql)
-- Tạo các role, schema auth/storage và hàm auth.uid() mà policy RLS cũ dùng.
-- =====================================================================
create extension if not exists pgcrypto;

do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin noinherit; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin noinherit; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin noinherit bypassrls; end if;
  if not exists (select 1 from pg_roles where rolname='authenticator') then
    execute format('create role authenticator login noinherit password %L', current_setting('zizi.authenticator_password', true));
  end if;
end $$;
grant anon, authenticated, service_role to authenticator;

create schema if not exists auth;
create schema if not exists storage;
grant usage on schema auth, storage to anon, authenticated, service_role;

-- Bảng người dùng, giữ tên cột như Supabase để chuyển dữ liệu 1:1
create table if not exists auth.users (
  id                   uuid primary key default gen_random_uuid(),
  aud                  text default 'authenticated',
  role                 text default 'authenticated',
  email                text unique,
  encrypted_password   text,
  email_confirmed_at   timestamptz,
  recovery_token       text,
  recovery_sent_at     timestamptz,
  last_sign_in_at      timestamptz,
  raw_app_meta_data    jsonb default '{"provider":"email","providers":["email"]}'::jsonb,
  raw_user_meta_data   jsonb default '{}'::jsonb,
  banned_until         timestamptz,
  created_at           timestamptz default now(),
  updated_at           timestamptz default now()
);
create table if not exists auth.refresh_tokens (
  id          bigserial primary key,
  token_hash  text unique not null,
  user_id     uuid not null references auth.users(id) on delete cascade,
  revoked     bool not null default false,
  parent      text,
  created_at  timestamptz default now(),
  expires_at  timestamptz not null
);
create index if not exists idx_rt_user on auth.refresh_tokens(user_id);
create table if not exists auth.one_time_tokens (
  token_hash  text primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  kind        text not null,              -- recovery | invite | oauth_state
  created_at  timestamptz default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);
create table if not exists auth.identities (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  provider    text not null,
  provider_id text not null,
  identity_data jsonb,
  created_at  timestamptz default now(),
  unique(provider, provider_id)
);

-- Hàm giống hệt Supabase: đọc claim từ JWT mà PostgREST gắn vào phiên
create or replace function auth.uid() returns uuid language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                  (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid
$$;
create or replace function auth.role() returns text language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''),
                  (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'))::text
$$;
create or replace function auth.email() returns text language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claim.email', true), ''),
                  (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email'))::text
$$;
create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
$$;
grant execute on all functions in schema auth to anon, authenticated, service_role;

-- Kho file: chỉ là siêu dữ liệu, file thật nằm trên volume /data/storage/<bucket>/<path>
create table if not exists storage.buckets (
  id         text primary key,
  name       text not null,
  public     bool default false,
  created_at timestamptz default now()
);
create table if not exists storage.objects (
  id         uuid primary key default gen_random_uuid(),
  bucket_id  text references storage.buckets(id),
  name       text not null,
  owner      uuid,
  metadata   jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  unique(bucket_id, name)
);
alter table storage.objects enable row level security;
create or replace function storage.foldername(name text) returns text[] language sql immutable as $$
  select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'),1)-1]
$$;
grant all on storage.objects, storage.buckets to authenticated, service_role;
grant select on storage.objects, storage.buckets to anon;
insert into storage.buckets(id,name,public) values ('covers','covers',true) on conflict do nothing;

-- Quyền mặc định giống Supabase: bảng public cấp cho mọi role, RLS quyết định thực tế
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
