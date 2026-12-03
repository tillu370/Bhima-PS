# Password + Profile reauthentication code login

## Deployment status — 3 December 2026

The preparation and reauthentication migrations, plus the updated `login-email-otp` Edge Function, are deployed to `scjesfsrrgawtojuwzlk`. Login now calls the same `supabase.auth.reauthenticate()` sender used by Profile > Update password. No Magic Link template change is needed, and login never changes the user's password.

The new frontend is built locally but not published. The enforcement migration remains unapplied to avoid locking out users of the old live frontend. The live website still uses its existing password login until the coordinated frontend/enforcement rollout.

## How it works

1. The Edge Function checks the email/password with Supabase Auth using an isolated, server-only client. Supabase handles CAPTCHA when enabled. The browser receives no password-only session.
2. After checking the rate limit and reserving a challenge, the same client calls `reauthenticate()`. This uses the existing password reauthentication email template. A service-only SQL function binds the challenge to the newly sent nonce hash and timestamp. The temporary password session is revoked in a `finally` block, including on send failures.
3. The browser submits its challenge ID and code. A service-only SQL verifier checks the nonce hash, current Auth nonce, email identity, expiry, attempt budget and replay status. A new Profile code request invalidates the older login code.
4. After code verification, the server uses Auth admin `generateLink` and immediately exchanges the generated token internally to obtain a fresh Auth session. This operation sends no email; the generated link/hash never reaches the browser. The database atomically consumes the challenge and grants access to that exact session before tokens are returned.

There is no public Supabase endpoint that independently verifies a reauthentication nonce for login. The custom verifier reads `auth.users.reauthentication_token` and `reauthentication_sent_at` without modifying Auth-owned data. It uses the same SHA-224(email + nonce) hash as Supabase Auth. This is an explicit dependency on Auth implementation details; an incompatible schema/hash change fails closed and requires updating this integration. This remains an application access gate, not native `aal2` MFA.

## Deployment order

1. Apply `migrations/2026-12-login-email-otp.sql` after the base schema. This prepares the service-only tables and RPCs.
2. Apply `migrations/2026-12-login-reauthentication.sql`. This adds the nonce verifier and requires successful code verification before granting a session. Always reapply this after rerunning the base preparation migration.
3. Set `APP_ALLOWED_ORIGINS` to the actual website origins. Hosted functions receive `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` automatically. Never expose the service key to the browser.
4. Deploy the function:

   ```powershell
   supabase functions deploy login-email-otp --project-ref scjesfsrrgawtojuwzlk --no-verify-jwt
   ```

   Gateway JWT checking is disabled because this endpoint starts before login. Password verification, rate limits, nonce checks and service-only database functions authenticate the flow.
5. Keep the existing **Reauthentication** email template. It already contains the code used by Profile. No new template is required. Email OTP expiry is configured to 600 seconds; this integration requires it to remain at 600 seconds. Built-in email delivery has the same recipient/rate restrictions as the Profile flow. For wider customer delivery, configure SMTP in Supabase when required.
6. Publish the new frontend and verify email delivery with an authorized inbox. Then apply `migrations/2026-12-login-email-otp-enforce.sql`. Existing sessions must complete the new login afterward. Do not rerun `schema.sql` afterward without reapplying enforcement.
7. If using `get-whatsapp-connection`, redeploy it too: its shared admin handler now checks the verified-session grant before service-role access.

## Security and behavior

- Ten password attempts per normalized-email hash per ten minutes; sixty-second resend cooldown; one challenge per account; ten-minute expiry; five code attempts.
- No passwords or raw OTPs are stored in challenge tables. The nonce hash and its timestamp are service-only. Codes, passwords and session tokens are not logged by this handler.
- Code verification and challenge completion use database locking/atomic updates. A repeated code submission cannot create another verified session. A failed session exchange requires restarting login.
- Verification grants bind both user ID and Auth session ID; refreshing that session retains verification. New sessions must verify again. Grants cascade away when Auth deletes a session.
- With enforcement activated, profiles, wishlists, orders and enquiries require verification. Admin/storage policies use the gated `is_admin()`. Approved reviews and existing anonymous public flows remain available.
- `AuthContext` checks verification before exposing an app login. Recovery sessions can still reset passwords through Auth, but do not grant private app access. Public Auth user-management APIs and intentionally public WhatsApp/guest APIs remain unchanged.
- Future private tables, privileged RPCs and service-role endpoints must enforce this verification gate too.

## Validation

Run `npm run test:auth` with Node 22.18+ or Node 24+. Tests cover the handler and real PostgreSQL semantics through PGlite, including permissions, hash binding, stale/replaced codes, expiry, attempts, concurrent verification, replay, session identity and RLS. Run `npm run build` for frontend compilation.

`tests/login-email-otp-live.mjs` is an explicit opt-in hosted smoke test using `BPS_PROJECT_REF` and a management token in `SUPABASE_ACCESS_TOKEN`. It creates a synthetic temporary user, seeds a known reauthentication nonce only on that test user, verifies it through the deployed handler, checks grants/replay, and deletes the user. It sends no email and does not validate inbox delivery. Production code never writes Auth nonce fields.

Before activation, test correct credentials -> reauthentication email -> correct code -> account, wrong credentials, expired/reused codes, resend, CAPTCHA if enabled, session refresh, Profile password change, and direct password/email-only sessions being denied private data after enforcement.

Implementation references: [Supabase reauthenticate](https://supabase.com/docs/reference/javascript/auth-reauthenticate), [Auth nonce verification](https://github.com/supabase/auth/blob/master/internal/api/reauthenticate.go), [Auth token hashing](https://github.com/supabase/auth/blob/master/internal/crypto/crypto.go).
