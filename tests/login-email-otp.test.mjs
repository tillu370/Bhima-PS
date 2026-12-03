import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoginHandler } from '../supabase/functions/login-email-otp/handler.ts';

const user = '11111111-1111-4111-8111-111111111111';
const challenge = '22222222-2222-4222-8222-222222222222';
const sessionId = '33333333-3333-4333-8333-333333333333';
const token = `header.${Buffer.from(JSON.stringify({ session_id: sessionId })).toString('base64url')}.signature`;
function fixture(overrides = {}) {
  const calls = [];
  const rpcResults = { login_rate_limit: true, begin_login_challenge: challenge,
    bind_login_reauthentication: true, verify_login_reauthentication: overrides.badCode ? [] : [{ user_id: user, email: 'person@example.com' }], finish_login_challenge: true,
    ...overrides.rpc };
  const handler = createLoginHandler({ url: 'https://example.supabase.co', anonKey: 'anon', serviceKey: 'service', origins: ['https://shop.test'],
    createClient: (_url, key) => ({
      rpc: async (name, args) => { calls.push({ name, args, key }); return { data: rpcResults[name], error: overrides.dbError }; },
      auth: {
        signInWithPassword: async args => { calls.push({ name: 'password', args, key }); return overrides.badPassword
          ? { error: overrides.passwordError || { code: 'invalid_credentials' } } : { data: { user: { id: user, email: 'person@example.com' }, session: { access_token: 'password-token' } } }; },
        reauthenticate: async () => { calls.push({ name: 'send', key }); return { error: overrides.sendError }; },
        verifyOtp: async args => { calls.push({ name: 'verify', args, key }); return {
          data: { user: { id: user }, session: { access_token: token, refresh_token: 'refresh' } } }; },
        admin: { generateLink: async args => { calls.push({ name: 'generate', args, key }); return { data: { user: { id: user }, properties: { hashed_token: 'server-only-hash' } } }; }, signOut: async (...args) => { calls.push({ name: 'revoke', args, key }); return {}; } },
      },
    }),
  });
  return { calls, request: async body => {
    const response = await handler(new Request('https://example.test', { method: 'POST', headers: { Origin: 'https://shop.test' }, body: JSON.stringify(body) }));
    return { status: response.status, body: await response.json() };
  }, handler };
}
const start = { action: 'start', email: 'Person@example.com', password: 'correct', captchaToken: 'captcha' };
const verify = { action: 'verify', challenge, code: '123456' };

test('correct password sends Profile reauthentication code and revokes temporary session', async () => {
  const f = fixture(); const res = await f.request(start);
  assert.equal(res.status, 200); assert.deepEqual(res.body, { challenge, expiresIn: 600 });
  assert.deepEqual(f.calls.map(c => c.name), ['login_rate_limit', 'password', 'begin_login_challenge', 'send', 'bind_login_reauthentication', 'revoke']);
  assert.equal(f.calls[1].key, 'anon'); assert.equal(f.calls[1].args.options.captchaToken, 'captcha');
  assert.equal(f.calls.find(c => c.name === 'send').key, 'anon');
  assert.equal(f.calls.at(-1).name, 'revoke');
  assert.equal(JSON.stringify(res.body).includes('token'), false);
});
test('incorrect password never sends email or creates challenge', async () => {
  const f = fixture({ badPassword: true }); const response = await f.request(start);
  assert.equal(response.status, 401);
  assert.match(response.body.error, /Email or password is incorrect/);
  assert.doesNotMatch(response.body.error, /CAPTCHA/);
  assert.deepEqual(f.calls.map(c => c.name), ['login_rate_limit', 'password']);
});
test('password failures distinguish confirmation, CAPTCHA, rate limits and service errors', async () => {
  for (const [passwordError, status, message] of [
    [{ code: 'email_not_confirmed' }, 401, /Confirm your email/],
    [{ code: 'captcha_failed' }, 400, /CAPTCHA verification failed/],
    [{ status: 429 }, 429, /Too many login attempts/],
    [{ status: 500, message: 'internal details' }, 503, /temporarily unavailable/],
  ]) {
    const f = fixture({ badPassword: true, passwordError });
    const response = await f.request(start);
    assert.equal(response.status, status); assert.match(response.body.error, message);
    assert.ok(!f.calls.some(c => c.name === 'send'));
  }
});
test('account rate limit stops password attempts', async () => {
  const f = fixture({ rpc: { login_rate_limit: false } }); assert.equal((await f.request(start)).status, 429);
  assert.equal(f.calls.length, 1);
});
test('resend cooldown stops duplicate email', async () => {
  const f = fixture({ rpc: { begin_login_challenge: null } }); assert.equal((await f.request(start)).status, 429);
  assert.ok(!f.calls.some(c => c.name === 'send'));
});
test('successful OTP grants the exact session before returning tokens', async () => {
  const f = fixture(); const res = await f.request(verify);
  assert.equal(res.status, 200); assert.equal(res.body.session.access_token, token);
  assert.deepEqual(f.calls.map(c => c.name), ['verify_login_reauthentication', 'generate', 'verify', 'finish_login_challenge']);
  assert.deepEqual(f.calls.at(-1).args, { p_id: challenge, p_user: user, p_session: sessionId });
});
test('bad code does not grant session', async () => {
  const f = fixture({ badCode: true }); const res = await f.request(verify);
  assert.equal(res.status, 401); assert.equal(res.body.session, undefined);
  assert.ok(!f.calls.some(c => c.name === 'finish_login_challenge'));
});
test('expired/exhausted/nonexistent challenge never reaches Auth verification', async () => {
  const f = fixture({ rpc: { verify_login_reauthentication: [] } }); assert.equal((await f.request(verify)).status, 401);
  assert.equal(f.calls.length, 1);
});
test('challenge replay revokes new session and returns no tokens', async () => {
  const f = fixture({ rpc: { finish_login_challenge: false } }); const res = await f.request(verify);
  assert.equal(res.status, 401); assert.equal(res.body.session, undefined);
  assert.equal(f.calls.at(-1).name, 'revoke');
});
test('database errors fail closed without leaking credentials', async () => {
  const f = fixture({ dbError: { message: 'sensitive' } }); const res = await f.request(start);
  assert.equal(res.status, 503); assert.equal(JSON.stringify(res).includes('sensitive'), false);
});
test('invalid input, disallowed origins and unsupported methods are rejected', async () => {
  const f = fixture(); assert.equal((await f.request({ ...verify, code: 'nope' })).status, 400);
  assert.equal((await f.request({ ...start, password: '' })).status, 400);
  assert.equal((await f.handler(new Request('https://example.test', { headers: { Origin: 'https://evil.test' } }))).status, 403);
  assert.equal((await f.handler(new Request('https://example.test'))).status, 405);
  assert.equal(f.calls.length, 0);
});


test('email send failure revokes password session without returning a challenge', async () => {
  const f = fixture({ sendError: true }); const res = await f.request(start);
  assert.equal(res.status, 429); assert.equal(res.body.challenge, undefined);
  assert.equal(f.calls.at(-1).name, 'revoke');
  assert.ok(!f.calls.some(c => c.name === 'bind_login_reauthentication'));
});
test('failed nonce binding fails closed and revokes temporary session', async () => {
  const f = fixture({ rpc: { bind_login_reauthentication: false } });
  const res = await f.request(start);
  assert.equal(res.status, 503); assert.equal(res.body.challenge, undefined);
  assert.equal(f.calls.at(-1).name, 'revoke');
});
