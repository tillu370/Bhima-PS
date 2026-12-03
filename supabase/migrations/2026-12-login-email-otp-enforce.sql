-- Activate only after email delivery and the OTP frontend are ready.
begin;
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select public.is_login_verified() and exists (
    select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;

-- Restrictive policies AND with existing ownership policies (never replace them).
do $$ declare t text; begin
  foreach t in array array['profiles','wishlist','orders','enquiries'] loop
    execute format('drop policy if exists "require verified login" on public.%I', t);
    execute format('create policy "require verified login" on public.%I as restrictive for all to authenticated using (public.is_login_verified()) with check (public.is_login_verified())', t);
  end loop;
end $$;
drop policy if exists "verified review read" on public.reviews;
create policy "verified review read" on public.reviews as restrictive for select to authenticated
  using (status = 'approved' or public.is_login_verified());
drop policy if exists "verified review insert" on public.reviews;
create policy "verified review insert" on public.reviews as restrictive for insert to authenticated
  with check (public.is_login_verified());
-- Admin policies, including storage and WhatsApp tables, call is_admin().
commit;
