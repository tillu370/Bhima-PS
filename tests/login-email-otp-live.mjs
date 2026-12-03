// Explicit opt-in smoke test. Creates/deletes one synthetic user; sends no email.
// Usage: BPS_PROJECT_REF=<ref> SUPABASE_ACCESS_TOKEN=<management token> node tests/login-email-otp-live.mjs
import assert from 'node:assert/strict';
import { randomUUID, randomInt } from 'node:crypto';

const ref = process.env.BPS_PROJECT_REF;
const managementToken = process.env.SUPABASE_ACCESS_TOKEN;
if (!ref || !managementToken) throw new Error('BPS_PROJECT_REF and SUPABASE_ACCESS_TOKEN are required.');
const url = `https://${ref}.supabase.co`;
const keysResponse = await fetch(`https://api.supabase.com/v1/projects/${ref}/api-keys`, {
  headers: { Authorization: `Bearer ${managementToken}` },
});
assert.equal(keysResponse.status, 200, 'Management API access');
const keys = await keysResponse.json();
const service = keys.find(k => k.name === 'service_role')?.api_key;
const anon = keys.find(k => k.name === 'anon')?.api_key;
assert.ok(service && anon, 'Project API credentials available');
async function request(path, body, key = service, method = 'POST', bearer = key) {
  const response = await fetch(`${url}${path}`, {
    method, headers: { apikey: key, Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data; try { data = JSON.parse(text); } catch { data = null; }
  return { status: response.status, data };
}
let userId;
try {
  const email = `bps-otp-probe-${randomUUID()}@example.invalid`;
  const password = `Bps!${randomUUID()}-Aa9`;
  const created = await request('/auth/v1/admin/users', { email, password, email_confirm: true });
  assert.equal(created.status, 200, 'Synthetic user creation');
  userId = created.data.id;
  assert.ok(userId);
  const wrong = await request('/functions/v1/login-email-otp', { action: 'start', email, password: 'incorrect-password' }, anon);
  assert.equal(wrong.status, 401, 'Incorrect password rejected before email send');
  const passwordLogin = await request('/auth/v1/token?grant_type=password', { email, password }, anon);
  assert.equal(passwordLogin.status, 200, 'Native password credentials valid');
  const passwordGrant = await request('/rest/v1/rpc/is_login_verified', {}, anon, 'POST', passwordLogin.data.access_token);
  assert.equal(passwordGrant.data, false, 'Password-only session has no verification grant');
  const challenge = await request('/rest/v1/rpc/begin_login_challenge', { p_user: userId, p_email: email });
  assert.equal(challenge.status, 200, 'Service-only challenge creation');
  // Fixture only: seed a synthetic reauthentication nonce on this temporary user.
  // Production code only reads auth.users; it never writes the Auth nonce fields.
  assert.match(userId, /^[0-9a-f-]{36}$/i);
  const code = String(randomInt(10000000, 100000000));
  const seeded = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: 'POST', headers: { Authorization: `Bearer ${managementToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: `update auth.users set reauthentication_token=encode(sha224(convert_to(email || '${code}','UTF8')),'hex'), reauthentication_sent_at=now() where id='${userId}'::uuid and email like 'bps-otp-probe-%@example.invalid'` }),
  });
  assert.equal(seeded.ok, true, 'Seed synthetic Auth nonce fixture');
  const bound = await request('/rest/v1/rpc/bind_login_reauthentication', { p_id: challenge.data });
  assert.equal(bound.data, true, 'Challenge bound to synthetic reauthentication nonce');
  const verified = await request('/functions/v1/login-email-otp', { action: 'verify', challenge: challenge.data, code }, anon);
  assert.equal(verified.status, 200, 'Hosted Edge Function verifies reauthentication nonce fixture');
  assert.ok(verified.data.session?.access_token, 'Verified session issued');
  const grant = await request('/rest/v1/rpc/is_login_verified', {}, anon, 'POST', verified.data.session.access_token);
  assert.equal(grant.data, true, 'Exact session receives database grant');
  const replay = await request('/functions/v1/login-email-otp', { action: 'verify', challenge: challenge.data, code }, anon);
  assert.equal(replay.status, 401, 'Consumed challenge replay rejected');
  console.log('PASS: hosted password rejection, password-only grant denial, reauthentication nonce fixture verification, verified-session grant, and replay denial. No email sent.');
} finally {
  if (userId) {
    const deleted = await request(`/auth/v1/admin/users/${userId}`, undefined, service, 'DELETE');
    assert.equal(deleted.status, 200, 'Synthetic test account cleanup');
    console.log('Synthetic test account removed.');
  }
}
