import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { PageHero, PageSection } from '../components/PageHero.jsx';
import { supabase } from '../lib/supabase.js';

export default function Login() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [mode, setMode] = useState(params.get('mode') === 'reset' ? 'reset' : 'login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const [resendSeconds, setResendSeconds] = useState(0);
  useEffect(() => {
    if (resendSeconds <= 0) return;
    const timer = setTimeout(() => setResendSeconds(seconds => seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendSeconds]);
  const captchaBox = useRef(null);
  const captchaWidget = useRef(null);
  const captchaToken = useRef('');
  useEffect(() => {
    const sitekey = import.meta.env.VITE_SUPABASE_CAPTCHA_SITE_KEY;
    if (!sitekey) return;
    let cancelled = false;
    const render = () => {
      if (cancelled || !window.turnstile || captchaWidget.current !== null) return;
      captchaWidget.current = window.turnstile.render(captchaBox.current, {
        sitekey, callback: token => { captchaToken.current = token; },
        'expired-callback': () => { captchaToken.current = ''; },
        'error-callback': () => { captchaToken.current = ''; }
      });
    };
    let script = document.querySelector('script[data-bps-turnstile]');
    if (!script) {
      script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true; script.dataset.bpsTurnstile = 'true'; document.head.appendChild(script);
    }
    script.addEventListener('load', render); render();
    return () => {
      cancelled = true; script.removeEventListener('load', render);
      if (captchaWidget.current !== null) window.turnstile?.remove(captchaWidget.current);
      captchaWidget.current = null; captchaToken.current = '';
    };
  }, []);
  useEffect(() => {
    const { data } = supabase.auth.onAuthStateChange(event => {
      if (event === 'PASSWORD_RECOVERY') setMode('reset');
    });
    return () => data.subscription.unsubscribe();
  }, []);
  const titles = { login: 'Log in', verify: 'Verify login code', signup: 'Create account', forgot: 'Forgot password', reset: 'Set new password' };
  async function loginRequest(body) {
    const { data, error } = await supabase.functions.invoke('login-email-otp', { body });
    if (error) {
      let detail;
      try { detail = await error.context?.json(); } catch { /* Network failure or non-JSON response. */ }
      throw new Error(detail?.error || 'Login service unavailable. Please try again.');
    }
    return data;
  }
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (mode === 'login' && resendSeconds > 0) return;
    setMessage(null);
    if (['signup', 'reset'].includes(mode) && password !== confirm) return setMessage({ error: true, text: 'Passwords do not match.' });
    setBusy(true);
    try {
      const token = captchaToken.current || undefined;
      if (!['reset', 'verify'].includes(mode) && import.meta.env.VITE_SUPABASE_CAPTCHA_SITE_KEY && !token) throw new Error('Complete the CAPTCHA before continuing.');
      let result;
      if (mode === 'login') {
        const data = await loginRequest({ action: 'start', email: email.trim(), password, captchaToken: token });
        setChallenge(data.challenge); setCode(''); setMode('verify'); setResendSeconds(60);
        setMessage({ text: 'A login code was sent to your email. Enter it within 10 minutes. Check your spam folder too.' });
        setPassword('');
        return;
      }
      if (mode === 'verify') {
        const data = await loginRequest({ action: 'verify', challenge, code: code.trim() });
        const { error } = await supabase.auth.setSession(data.session);
        if (error) throw error;
        setChallenge(null); setCode('');
        const next = params.get('next');
        navigate(next && /^\/(?!\/)[A-Za-z0-9_\-/?=&#%.]*$/.test(next) ? next : '/account', { replace: true });
        return;
      }
      if (mode === 'signup') result = await supabase.auth.signUp({ email: email.trim(), password, options: { captchaToken: token, emailRedirectTo: `${location.origin}/login` } });
      if (mode === 'forgot') result = await supabase.auth.resetPasswordForEmail(email.trim(), { captchaToken: token, redirectTo: `${location.origin}/login?mode=reset` });
      if (mode === 'reset') result = await supabase.auth.updateUser({ password });
      if (result.error) throw result.error;
      if (mode === 'signup') setMessage({ text: 'Check your email and click the confirmation link to verify your account. Then log in with your password and email code.' });
      else if (mode === 'forgot') setMessage({ text: 'If an account exists for this email, a password reset link will arrive shortly.' });
      else { await supabase.auth.signOut(); setMode('login'); setMessage({ text: 'Password updated. Log in with your new password.' }); }
      setPassword(''); setConfirm('');
    } catch (error) { setMessage({ error: true, text: error.message || 'Please try again.' }); }
    finally {
      setBusy(false); captchaToken.current = '';
      if (captchaWidget.current !== null) window.turnstile?.reset(captchaWidget.current);
    }
  }
  function switchMode(value) { setMode(value); setMessage(null); setPassword(''); setConfirm(''); setCode(''); setChallenge(null); }
  return <><PageHero title={titles[mode]} subtitle="Access your account securely with email." /><PageSection><div className="auth-wrap"><div className="form-card">
    <h2>{titles[mode]}</h2>
    {mode === 'login' && <p>Enter your email and password. If they are correct, we will email you a code to complete login.</p>}
    {mode === 'verify' && <p>Enter the code sent to {email}. You have up to five attempts. To resend, go back and enter your password again.</p>}
    {message && <p className={message.error ? 'form-error' : 'form-ok'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    <div ref={captchaBox} className="captcha-slot" />
    <form onSubmit={submit}>
      {mode !== 'reset' && <div className="field"><label htmlFor="authEmail">Email</label><input id="authEmail" type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} required disabled={busy || mode === 'verify'} /></div>}
      {['login', 'signup', 'reset'].includes(mode) && <div className="field"><label htmlFor="authPassword">Password</label><input id="authPassword" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} minLength={mode === 'login' ? undefined : 8} value={password} onChange={e => setPassword(e.target.value)} required disabled={busy} /></div>}
      {mode === 'verify' && <div className="field"><label htmlFor="authCode">Email verification code</label><input id="authCode" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6,10}" minLength={6} maxLength={10} value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} required disabled={busy} autoFocus /></div>}
      {['signup', 'reset'].includes(mode) && <div className="field"><label htmlFor="authConfirm">Confirm password</label><input id="authConfirm" type="password" autoComplete="new-password" minLength={8} value={confirm} onChange={e => setConfirm(e.target.value)} required disabled={busy} /></div>}
      <button className="btn btn-primary btn-block" disabled={busy || (mode === 'login' && resendSeconds > 0)}>{busy ? 'Please wait…' : mode === 'login' ? (resendSeconds > 0 ? `Resend available in ${resendSeconds}s` : 'Continue — send login code') : mode === 'verify' ? 'Verify code and log in' : mode === 'forgot' ? 'Send reset link' : titles[mode]}</button>
    </form>
    <div className="otp-actions">{mode !== 'login' && <button className="link-btn" disabled={busy} onClick={() => switchMode('login')}>Back to login</button>}{mode === 'login' && <><button className="link-btn" disabled={busy} onClick={() => switchMode('signup')}>Create account</button><button className="link-btn" disabled={busy} onClick={() => switchMode('forgot')}>Forgot password?</button></>}</div>
  </div></div></PageSection></>;
}
