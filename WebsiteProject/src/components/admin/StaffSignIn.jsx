import { useState } from 'react';
import { postSession } from './staffFetch';

const INPUT = 'mt-1 w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-[#9e4b13]/30 focus:border-[#9e4b13] outline-none';
const PRIMARY = 'w-full py-2.5 bg-[#9e4b13] text-white rounded-lg text-sm font-medium hover:bg-[#8a4211] transition-colors disabled:opacity-60';

function CodeInput({ value, onChange, autoFocus }) {
  return (
    <label className="block mb-5">
      <span className="text-sm font-medium text-slate-700">Authenticator code</span>
      <input
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9 ]{6,7}"
        title="The 6-digit code from your authenticator app"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={INPUT}
        autoFocus={autoFocus}
        required
        data-testid="input-staff-code"
      />
    </label>
  );
}

function ErrorText({ children }) {
  return children ? <p role="alert" className="mb-4 text-sm text-red-700" data-testid="text-staff-error">{children}</p> : null;
}

export function StaffSignIn({ notice, onSignedIn }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState(notice || '');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onSignedIn(await postSession('login', { username, password, code }));
    } catch (err) {
      setError(err.message);
      setCode('');
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="bg-white rounded-xl border border-slate-200 p-6 max-w-md mx-auto">
      <h2 className="text-lg font-semibold text-slate-900 mb-1">Staff sign-in</h2>
      <p className="text-sm text-slate-500 mb-5">Use your own staff account. You are signed out after four hours.</p>
      <label className="block mb-4">
        <span className="text-sm font-medium text-slate-700">Username</span>
        <input type="text" autoComplete="username" autoCapitalize="none" value={username}
          onChange={(e) => setUsername(e.target.value)} className={INPUT} required data-testid="input-staff-username" />
      </label>
      <label className="block mb-4">
        <span className="text-sm font-medium text-slate-700">Password</span>
        <input type="password" autoComplete="current-password" value={password}
          onChange={(e) => setPassword(e.target.value)} className={INPUT} required data-testid="input-staff-password" />
      </label>
      <CodeInput value={code} onChange={setCode} />
      <ErrorText>{error}</ErrorText>
      <button type="submit" disabled={busy} className={PRIMARY} data-testid="button-staff-sign-in">
        {busy ? 'Signing in…' : 'Sign in'}
      </button>
    </form>
  );
}

export function StepUpDialog({ onDone }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await postSession('verify', { code });
      onDone(true);
    } catch (err) {
      // The session itself ended: let the original request report it.
      if (err.status === 401) { onDone(true); return; }
      setError(err.message);
      setCode('');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-label="Confirm it is you">
      <form onSubmit={submit} className="w-full max-w-sm rounded-xl bg-white p-6 shadow-xl">
        <h2 className="text-lg font-semibold text-slate-900 mb-1">Confirm it is you</h2>
        <p className="text-sm text-slate-500 mb-4">This action needs a new code from your authenticator app. Each code works once.</p>
        <CodeInput value={code} onChange={setCode} autoFocus />
        <ErrorText>{error}</ErrorText>
        <button type="submit" disabled={busy} className={PRIMARY} data-testid="button-step-up-confirm">
          {busy ? 'Checking…' : 'Continue'}
        </button>
        <button type="button" onClick={() => onDone(false)} className="mt-2 w-full py-2 text-sm text-slate-500 hover:text-slate-700" data-testid="button-step-up-cancel">
          Cancel
        </button>
      </form>
    </div>
  );
}
