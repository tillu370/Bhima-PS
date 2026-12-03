-- Base preparation. Apply login-reauthentication.sql afterward for the Profile code sender.
begin;
create table if not exists public.login_challenges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null unique references auth.users(id) on delete cascade,
  email text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes',
  attempts int not null default 0
);
create table if not exists public.login_verified_sessions (
  session_id uuid primary key references auth.sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  verified_at timestamptz not null default now()
);
create table if not exists public.login_rate_limits (
  key text primary key,
  window_start timestamptz not null default now(),
  attempts int not null default 1
);
alter table public.login_challenges enable row level security;
alter table public.login_verified_sessions enable row level security;
alter table public.login_rate_limits enable row level security;
revoke all on public.login_challenges, public.login_verified_sessions, public.login_rate_limits from anon, authenticated;
grant all on public.login_challenges, public.login_verified_sessions, public.login_rate_limits to service_role;

create or replace function public.login_rate_limit(p_key text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  insert into public.login_rate_limits as r (key) values (p_key)
  on conflict (key) do update set
    attempts = case when r.window_start < now() - interval '10 minutes' then 1 else r.attempts + 1 end,
    window_start = case when r.window_start < now() - interval '10 minutes' then now() else r.window_start end
  returning attempts into n;
  delete from public.login_rate_limits where window_start < now() - interval '1 day';
  return n <= 10;
end $$;

create or replace function public.begin_login_challenge(p_user uuid, p_email text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare result uuid;
begin
  insert into public.login_challenges as c (user_id, email) values (p_user, p_email)
  on conflict (user_id) do update set id = gen_random_uuid(), email = excluded.email,
    created_at = now(), expires_at = now() + interval '10 minutes', attempts = 0
  where c.created_at < now() - interval '60 seconds'
  returning id into result;
  return result;
end $$;

create or replace function public.attempt_login_challenge(p_id uuid)
returns table(user_id uuid, email text)
language sql security definer set search_path = '' as $$
  update public.login_challenges c set attempts = attempts + 1
  where c.id = p_id and c.expires_at > now() and c.attempts < 5
  returning c.user_id, c.email;
$$;

create or replace function public.finish_login_challenge(p_id uuid, p_user uuid, p_session uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare consumed uuid;
begin
  -- Atomic consume prevents replay/concurrent verification from granting twice.
  delete from public.login_challenges c where c.id = p_id and c.user_id = p_user
    and c.expires_at > now() and c.attempts between 1 and 5 returning c.id into consumed;
  if consumed is null then return false; end if;
  if not exists (select 1 from auth.sessions s where s.id = p_session and s.user_id = p_user) then
    raise exception 'Invalid session';
  end if;
  insert into public.login_verified_sessions (session_id, user_id) values (p_session, p_user);
  return true;
end $$;

revoke all on function public.login_rate_limit(text), public.begin_login_challenge(uuid,text),
  public.attempt_login_challenge(uuid), public.finish_login_challenge(uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function public.login_rate_limit(text), public.begin_login_challenge(uuid,text),
  public.attempt_login_challenge(uuid), public.finish_login_challenge(uuid,uuid,uuid) to service_role;

create or replace function public.is_login_verified() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.login_verified_sessions v
    where v.session_id::text = auth.jwt()->>'session_id' and v.user_id = auth.uid());
$$;
revoke all on function public.is_login_verified() from public;
grant execute on function public.is_login_verified() to anon, authenticated, service_role;

-- Activate the separate enforcement migration only after code delivery and frontend are ready.
commit;
