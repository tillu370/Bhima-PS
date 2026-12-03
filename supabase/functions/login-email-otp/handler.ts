type Config = {
  url: string; anonKey: string; serviceKey: string; origins: string[];
  createClient: (...args: any[]) => any;
};
class LoginError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createLoginHandler(config: Config) {
  const client = (key: string) => config.createClient(config.url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return async (req: Request): Promise<Response> => {
    const origin = req.headers.get('origin');
    const headers: Record<string, string> = {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Vary': 'Origin',
      'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
    };
    if (origin && !config.origins.includes(origin)) return new Response('Forbidden origin', { status: 403 });
    if (origin) headers['Access-Control-Allow-Origin'] = origin;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    const db = client(config.serviceKey);
    const rpc = async (name: string, args: object) => {
      const { data, error } = await db.rpc(name, args);
      if (error) throw new Error('Database unavailable');
      return data;
    };
    try {
      if (req.method !== 'POST') throw new LoginError(405, 'POST required.');
      const raw = await req.text();
      if (raw.length > 8192) throw new LoginError(413, 'Request too large.');
      let body;
      try { body = JSON.parse(raw); } catch { throw new LoginError(400, 'Invalid request.'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LoginError(400, 'Invalid request.');
      if (body.action === 'start') {
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
            typeof body.password !== 'string' || !body.password || body.password.length > 1024 ||
            (body.captchaToken !== undefined && typeof body.captchaToken !== 'string')) {
          throw new LoginError(400, 'Enter a valid email and password.');
        }
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email));
        const key = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
        if (!await rpc('login_rate_limit', { p_key: key })) throw new LoginError(429, 'Too many attempts. Try again in 10 minutes.');
        const passwordClient = client(config.anonKey);
        const { data, error } = await passwordClient.auth.signInWithPassword({
          email, password: body.password, options: { captchaToken: body.captchaToken },
        });
        if (error || !data.user || !data.session) {
          if (error?.code === 'invalid_credentials') {
            throw new LoginError(401, 'Email or password is incorrect. If you changed your password in Profile, use the new password.');
          }
          if (error?.code === 'email_not_confirmed') {
            throw new LoginError(401, 'Confirm your email using the signup email before logging in.');
          }
          if (error?.code === 'captcha_failed') {
            throw new LoginError(400, 'CAPTCHA verification failed. Complete it again and retry.');
          }
          if (error?.status === 429) {
            throw new LoginError(429, 'Too many login attempts. Wait a few minutes before trying again.');
          }
          throw new LoginError(503, 'Password verification is temporarily unavailable. Please try again shortly.');
        }
        try {
          const challenge = await rpc('begin_login_challenge', { p_user: data.user.id, p_email: data.user.email });
          if (!challenge) throw new LoginError(429, 'Wait 60 seconds before requesting another code.');
          // Same built-in sender as Profile > Update password. The temporary
          // signed-in client stays on the server and is never sent to the browser.
          const sent = await passwordClient.auth.reauthenticate();
          if (sent.error) throw new LoginError(429, 'Could not send the code. Wait a minute and try again.');
          if (!await rpc('bind_login_reauthentication', { p_id: challenge })) throw new Error('Could not bind code');
          return new Response(JSON.stringify({ challenge, expiresIn: 600 }), { headers });
        } finally {
          // Local scope: do not sign out the user's other devices.
          const revoked = await db.auth.admin.signOut(data.session.access_token, 'local');
          if (revoked.error) throw new Error('Session cleanup failed');
        }
      }
      if (body.action === 'verify') {
        if (typeof body.challenge !== 'string' || !uuid.test(body.challenge) ||
            typeof body.code !== 'string' || !/^[0-9]{6,10}$/.test(body.code)) {
          throw new LoginError(400, 'Enter the code from your email.');
        }
        const rows = await rpc('verify_login_reauthentication', { p_id: body.challenge, p_code: body.code });
        const pending = rows?.[0];
        if (!pending) throw new LoginError(401, 'Invalid or expired code. You have up to five attempts; otherwise start login again.');
        // Reauthentication has no standalone public verification/session API.
        // The service-only SQL verifier above validates the nonce first. Then
        // generate and exchange a server-only Auth token to issue a fresh session.
        // generateLink does not send an email, and neither its link nor hash is returned.
        const generated = await db.auth.admin.generateLink({ type: 'magiclink', email: pending.email });
        if (generated.error || generated.data?.user?.id !== pending.user_id || !generated.data?.properties?.hashed_token) {
          throw new Error('Could not create session');
        }
        const { data, error } = await client(config.anonKey).auth.verifyOtp({
          token_hash: generated.data.properties.hashed_token, type: 'magiclink',
        });
        if (error || !data.session || data.user?.id !== pending.user_id) {
          if (data?.session) await db.auth.admin.signOut(data.session.access_token, 'local');
          throw new LoginError(401, 'Could not complete login. Please start again.');
        }
        // Token came directly from Supabase Auth, not from the request.
        let granted = false;
        try {
          const payload = data.session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
          const claims = JSON.parse(atob(payload));
          if (!uuid.test(claims.session_id)) throw new Error('Missing session');
          granted = await rpc('finish_login_challenge', {
            p_id: body.challenge, p_user: pending.user_id, p_session: claims.session_id,
          });
        } finally {
          if (!granted) await db.auth.admin.signOut(data.session.access_token, 'local');
        }
        if (!granted) throw new LoginError(401, 'Login expired. Start again.');
        return new Response(JSON.stringify({ session: {
          access_token: data.session.access_token, refresh_token: data.session.refresh_token,
        } }), { headers });
      }
      throw new LoginError(400, 'Unknown login action.');
    } catch (error) {
      return new Response(JSON.stringify({ error: error instanceof LoginError ? error.message : 'Login temporarily unavailable. Please try again.' }), {
        status: error instanceof LoginError ? error.status : 503, headers,
      });
    }
  };
}
