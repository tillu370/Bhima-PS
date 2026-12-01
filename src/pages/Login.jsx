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
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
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
  const titles = { login: 'Log in', signup: 'Create account', forgot: 'Forgot password', reset: 'Set new password' };
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setMessage(null);
    if (['signup', 'reset'].includes(mode) && password !== confirm) return setMessage({ error: true, text: 'Passwords do not match.' });
    setBusy(true);
    try {
      const token = captchaToken.current || undefined;
      if (!['reset', 'verify'].includes(mode) && import.meta.env.VITE_SUPABASE_CAPTCHA_SITE_KEY && !token) throw new Error('Complete the CAPTCHA before continuing.');
      let result;
      if (mode === 'login') result = await supabase.auth.signInWithPassword({ email: email.trim(), password, options: { captchaToken: token } });
      if (mode === 'signup') result = await supabase.auth.signUp({ email: email.trim(), password, options: { captchaToken: token, emailRedirectTo: `${location.origin}/login` } });
      if (mode === 'forgot') result = await supabase.auth.resetPasswordForEmail(email.trim(), { captchaToken: token, redirectTo: `${location.origin}/login?mode=reset` });
      if (mode === 'reset') result = await supabase.auth.updateUser({ password });
      if (result.error) throw result.error;
      if (mode === 'login') {
        const next = params.get('next');
        navigate(next && /^\/(?!\/)[A-Za-z0-9_\-/?=&#%.]*$/.test(next) ? next : '/account', { replace: true });
      } else if (mode === 'signup') setMessage({ text: 'Check your email and click the confirmation link to verify your account.' });
      else if (mode === 'forgot') setMessage({ text: 'If an account exists for this email, a password reset link will arrive shortly.' });
      else { await supabase.auth.signOut(); setMode('login'); setMessage({ text: 'Password updated. Log in with your new password.' }); }
      setPassword(''); setConfirm('');
    } catch (error) { setMessage({ error: true, text: error.message || 'Please try again.' }); }
    finally {
      setBusy(false); captchaToken.current = '';
      if (captchaWidget.current !== null) window.turnstile?.reset(captchaWidget.current);
    }
  }
  function switchMode(value) { setMode(value); setMessage(null); setPassword(''); setConfirm(''); }
  return <><PageHero title={titles[mode]} subtitle="Access your account securely with email." /><PageSection><div className="auth-wrap"><div className="form-card">
    <h2>{titles[mode]}</h2>
    {message && <p className={message.error ? 'form-error' : 'form-ok'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
    <div ref={captchaBox} className="captcha-slot" />
    <form onSubmit={submit}>
      {mode !== 'reset' && <div className="field"><label htmlFor="authEmail">Email</label><input id="authEmail" type="email" autoComplete="email" value={email} onChange={e => setEmail(e.target.value)} required disabled={busy || mode === 'verify'} /></div>}
      {mode !== 'forgot' && <div className="field"><label htmlFor="authPassword">Password</label><input id="authPassword" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} minLength={mode === 'login' ? undefined : 8} value={password} onChange={e => setPassword(e.target.value)} required disabled={busy} /></div>}
      {['signup', 'reset'].includes(mode) && <div className="field"><label htmlFor="authConfirm">Confirm password</label><input id="authConfirm" type="password" autoComplete="new-password" minLength={8} value={confirm} onChange={e => setConfirm(e.target.value)} required disabled={busy} /></div>}
      <button className="btn btn-primary btn-block" disabled={busy}>{busy ? 'Please wait…' : mode === 'forgot' ? 'Send reset link' : titles[mode]}</button>
    </form>
    <div className="otp-actions">{mode !== 'login' && <button className="link-btn" disabled={busy} onClick={() => switchMode('login')}>Back to login</button>}{mode === 'login' && <><button className="link-btn" onClick={() => switchMode('signup')}>Create account</button><button className="link-btn" onClick={() => switchMode('forgot')}>Forgot password?</button></>}</div>
  </div></div></PageSection></>;
}
