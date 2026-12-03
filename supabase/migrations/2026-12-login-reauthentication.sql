-- Apply after login-email-otp.sql and before publishing the reauthentication handler.
-- Reuses Supabase's password-change email without changing its email template.
begin;
alter table public.login_challenges add column if not exists nonce_hash text;
alter table public.login_challenges add column if not exists nonce_sent_at timestamptz;
alter table public.login_challenges add column if not exists code_verified_at timestamptz;

create or replace function public.begin_login_challenge(p_user uuid, p_email text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare result uuid;
begin
  insert into public.login_challenges as c (user_id, email) values (p_user, p_email)
  on conflict (user_id) do update set id = gen_random_uuid(), email = excluded.email,
    created_at = now(), expires_at = now() + interval '10 minutes', attempts = 0,
    nonce_hash = null, nonce_sent_at = null, code_verified_at = null
  where c.created_at < now() - interval '60 seconds'
  returning id into result;
  return result;
end $$;

create or replace function public.bind_login_reauthentication(p_id uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare result uuid;
begin
  -- Auth owns these fields. Read only: never edit auth.users or a user's password.
  -- Pin this challenge to the newly sent code, not a previous Profile code.
  update public.login_challenges c set nonce_hash = u.reauthentication_token,
    nonce_sent_at = u.reauthentication_sent_at
  from auth.users u where c.id = p_id and c.user_id = u.id and c.email = u.email
    and c.nonce_hash is null and c.code_verified_at is null
    and c.expires_at > now() and u.reauthentication_sent_at >= c.created_at
    and u.reauthentication_token ~ '^[0-9a-f]{56}$'
  returning c.id into result;
  return result is not null;
end $$;

create or replace function public.verify_login_reauthentication(p_id uuid, p_code text)
returns table(user_id uuid, email text)
language plpgsql security definer set search_path = '' as $$
declare c public.login_challenges%rowtype;
begin
  select * into c from public.login_challenges where id = p_id for update;
  if not found or c.expires_at <= now() or c.attempts >= 5 or c.nonce_hash is null
     or c.code_verified_at is not null or c.nonce_sent_at < now() - interval '10 minutes' then return; end if;
  update public.login_challenges set attempts = attempts + 1 where id = p_id;
  -- Supabase Auth GenerateTokenHash uses SHA-224(email + nonce).
  -- Fail closed if Auth changes the hash format or invalidates/replaces the code.
  if p_code !~ '^[0-9]{6,10}$' or
     c.nonce_hash <> encode(sha224(convert_to(c.email || p_code, 'UTF8')), 'hex') or
     not exists (select 1 from auth.users u where u.id = c.user_id and u.email = c.email
       and u.reauthentication_token = c.nonce_hash and u.reauthentication_sent_at = c.nonce_sent_at) then return; end if;
  update public.login_challenges set code_verified_at = now() where id = p_id;
  return query select c.user_id, c.email;
end $$;

create or replace function public.finish_login_challenge(p_id uuid, p_user uuid, p_session uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare consumed uuid;
begin
  delete from public.login_challenges c where c.id = p_id and c.user_id = p_user
    and c.expires_at > now() and c.code_verified_at is not null
    returning c.id into consumed;
  if consumed is null then return false; end if;
  if not exists (select 1 from auth.sessions s where s.id = p_session and s.user_id = p_user) then
    raise exception 'Invalid session';
  end if;
  insert into public.login_verified_sessions (session_id, user_id) values (p_session, p_user);
  return true;
end $$;

revoke all on function public.bind_login_reauthentication(uuid), public.verify_login_reauthentication(uuid,text) from public, anon, authenticated;
grant execute on function public.bind_login_reauthentication(uuid), public.verify_login_reauthentication(uuid,text) to service_role;
-- Retire the old code-less attempt operation; no browser can bypass verification.
revoke all on function public.attempt_login_challenge(uuid) from public, anon, authenticated, service_role;
commit;
