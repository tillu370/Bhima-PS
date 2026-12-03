import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

test('email OTP migration enforces session verification and atomic challenges in PostgreSQL', async t => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create schema storage;
      create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}', reauthentication_token text, reauthentication_sent_at timestamptz);
      create table auth.sessions (id uuid primary key, user_id uuid references auth.users(id));
      create function auth.jwt() returns jsonb language sql stable as
        $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt()->>'sub')::uuid $$;
      create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects (id uuid default gen_random_uuid(), bucket_id text);
      alter table storage.objects enable row level security;
      grant usage on schema auth, public, storage to anon, authenticated, service_role;
    `);
    await db.exec(await readFile(new URL('../supabase/schema.sql', import.meta.url), 'utf8'));
    const migration = await readFile(new URL('../supabase/migrations/2026-12-login-email-otp.sql', import.meta.url), 'utf8');
    await db.exec(migration);
    await db.exec(migration); // Idempotent preparation migration.
    const enforcement = await readFile(new URL('../supabase/migrations/2026-12-login-email-otp-enforce.sql', import.meta.url), 'utf8');
    await db.exec(enforcement);
    await db.exec(enforcement);
    const reauth = await readFile(new URL('../supabase/migrations/2026-12-login-reauthentication.sql', import.meta.url), 'utf8');
    await db.exec(reauth);
    await db.exec(reauth);
    await db.exec(`grant select, insert, update, delete on all tables in schema public, storage to anon, authenticated;
      revoke all on public.login_challenges, public.login_verified_sessions, public.login_rate_limits from anon, authenticated;`);
    const admin = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    const sid = '33333333-3333-4333-8333-333333333333';
    const directSid = '44444444-4444-4444-8444-444444444444';
    await db.query('insert into auth.users(id,email) values ($1,$2),($3,$4)', [admin, 'admin@test.com', other, 'other@test.com']);
    await db.query("update public.profiles set role='admin' where id=$1", [admin]);
    await db.query('insert into auth.sessions values ($1,$2),($3,$2)', [sid, admin, directSid]);
    const scalar = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0])[0];
    const asUser = async (user, session, fn) => {
      await db.query("select set_config('request.jwt.claims', $1, false)", [JSON.stringify({ sub: user, session_id: session, role: 'authenticated' })]);
      await db.exec('set role authenticated');
      try { await fn(); } finally { await db.exec('reset role'); }
    };
    let challenge;
    await t.test('rate limit permits ten attempts and rejects the eleventh', async () => {
      for (let i = 0; i < 10; i++) assert.equal(await scalar("select public.login_rate_limit('account')"), true);
      assert.equal(await scalar("select public.login_rate_limit('account')"), false);
    });
    await t.test('password-only session cannot read profile or use admin/storage privileges', async () => {
      await asUser(admin, sid, async () => {
        assert.equal(await scalar('select public.is_login_verified()'), false);
        assert.equal(await scalar('select public.is_admin()'), false);
        assert.equal(await scalar('select count(*) from public.profiles'), 0);
        await assert.rejects(db.query("insert into storage.objects(bucket_id) values ('product-images')"), /row-level security/);
        await assert.rejects(db.query('select public.begin_login_challenge($1,$2)', [admin, 'admin@test.com']), /permission denied/);
        await assert.rejects(db.query('insert into public.login_verified_sessions(session_id,user_id) values ($1,$2)', [sid, admin]), /permission denied/);
      });
    });
    await t.test('challenge binds only to a newly sent Profile nonce', async () => {
      challenge = await scalar('select public.begin_login_challenge($1,$2)', [admin, 'admin@test.com']);
      assert.ok(challenge);
      assert.equal(await scalar('select public.begin_login_challenge($1,$2)', [admin, 'admin@test.com']), null);
      assert.equal(await scalar('select public.bind_login_reauthentication($1)', [challenge]), false);
      await db.query("update auth.users set reauthentication_token=encode(sha224(convert_to(email || '12345678','UTF8')),'hex'), reauthentication_sent_at=now() where id=$1", [admin]);
      assert.equal(await scalar('select public.bind_login_reauthentication($1)', [challenge]), true);
      assert.equal(await scalar('select public.bind_login_reauthentication($1)', [challenge]), false);
      assert.equal(await scalar('select public.finish_login_challenge($1,$2,$3)', [challenge, admin, sid]), false);
    });
    await t.test('wrong code is rejected; code verification is atomic and one-time', async () => {
      assert.equal((await db.query('select * from public.verify_login_reauthentication($1,$2)', [challenge, '00000000'])).rows.length, 0);
      const results = await Promise.all(Array.from({ length: 3 }, () => db.query('select * from public.verify_login_reauthentication($1,$2)', [challenge, '12345678'])));
      assert.equal(results.filter(r => r.rows.length === 1).length, 1);
      assert.equal(await scalar('select public.finish_login_challenge($1,$2,$3)', [challenge, other, sid]), false);
      assert.equal(await scalar('select public.finish_login_challenge($1,$2,$3)', [challenge, admin, sid]), true);
      assert.equal(await scalar('select public.finish_login_challenge($1,$2,$3)', [challenge, admin, sid]), false);
    });
    await t.test('verified session has admin access; another session for same user does not', async () => {
      await asUser(admin, sid, async () => {
        assert.equal(await scalar('select public.is_login_verified()'), true);
        assert.equal(await scalar('select public.is_admin()'), true);
        assert.equal(await scalar('select count(*) from public.profiles'), 2);
        await db.query("insert into storage.objects(bucket_id) values ('product-images')");
      });
      await asUser(admin, directSid, async () => {
        assert.equal(await scalar('select public.is_login_verified()'), false);
        assert.equal(await scalar('select count(*) from public.profiles'), 0);
      });
      await asUser(other, sid, async () => assert.equal(await scalar('select public.is_login_verified()'), false));
    });
    await t.test('expired challenge cannot be attempted or completed', async () => {
      const expired = await scalar('select public.begin_login_challenge($1,$2)', [other, 'other@test.com']);
      await db.query("update public.login_challenges set expires_at = now()-interval '1 second' where id=$1", [expired]);
      assert.equal((await db.query('select * from public.verify_login_reauthentication($1,$2)', [expired, '12345678'])).rows.length, 0);
      assert.equal(await scalar('select public.finish_login_challenge($1,$2,$3)', [expired, other, sid]), false);
    });
    await t.test('five wrong codes exhaust the challenge even when the sixth is correct', async () => {
      await db.query('delete from public.login_challenges where user_id=$1', [other]);
      const c = await scalar('select public.begin_login_challenge($1,$2)', [other, 'other@test.com']);
      await db.query("update auth.users set reauthentication_token=encode(sha224(convert_to(email || '12345678','UTF8')),'hex'), reauthentication_sent_at=now() where id=$1", [other]);
      assert.equal(await scalar('select public.bind_login_reauthentication($1)', [c]), true);
      for (let i=0; i<5; i++) assert.equal((await db.query('select * from public.verify_login_reauthentication($1,$2)', [c, '00000000'])).rows.length, 0);
      assert.equal((await db.query('select * from public.verify_login_reauthentication($1,$2)', [c, '12345678'])).rows.length, 0);
    });
    await t.test('a code replaced by another Profile request invalidates the login challenge', async () => {
      await db.query('delete from public.login_challenges where user_id=$1', [other]);
      const c = await scalar('select public.begin_login_challenge($1,$2)', [other, 'other@test.com']);
      await db.query("update auth.users set reauthentication_token=encode(sha224(convert_to(email || '12345678','UTF8')),'hex'), reauthentication_sent_at=now() where id=$1", [other]);
      assert.equal(await scalar('select public.bind_login_reauthentication($1)', [c]), true);
      await db.query("update auth.users set reauthentication_token=encode(sha224(convert_to(email || '87654321','UTF8')),'hex'), reauthentication_sent_at=now() where id=$1", [other]);
      assert.equal((await db.query('select * from public.verify_login_reauthentication($1,$2)', [c, '12345678'])).rows.length, 0);
      assert.equal((await db.query('select * from public.verify_login_reauthentication($1,$2)', [c, '87654321'])).rows.length, 0);
    });
    await t.test('anonymous catalog remains accessible', async () => {
      await db.exec('set role anon');
      try { assert.ok(await scalar('select count(*) from public.products') > 0); }
      finally { await db.exec('reset role'); }
    });
    await t.test('deleting Auth session revokes app verification', async () => {
      await db.query('delete from auth.sessions where id=$1', [sid]);
      await asUser(admin, sid, async () => assert.equal(await scalar('select public.is_login_verified()'), false));
    });
  } finally { await db.close(); }
});
