import { useState } from 'react';
import { h } from '../../lib/h';
import { Fld } from '../../components/ui/Primitives';
import { B1, B2, INP } from '../../lib/constants';
import * as api from '../../lib/api';

// Popup shown right after a station account signs in. The dashboard stays locked until an officer of
// THIS station enters their own email + password. The SERVER does the checking.
export function OfficerVerify({ station, stationId, onVerified, onSignOut }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async event => {
    event.preventDefault();
    if (busy) return;
    if (!email.trim() || !password) return setError('Enter the officer email and password.');
    setBusy(true);
    setError('');
    try {
      const officer = await api.verifyOfficer(email.trim(), password);
      onVerified(officer);
    } catch (e) {
      setError(e.message);
      setPassword('');
    } finally { setBusy(false); }
  };

  return h`<div className="fixed inset-0 z-[65] bg-black/70 backdrop-blur-sm flex items-center justify-center p-3 overflow-y-auto">
    <form role="dialog" aria-modal="true" aria-labelledby="officer-verify-title" onSubmit=${submit} className="bg-cd border border-bd border-t-2 border-t-pr rounded-xl w-full max-w-md p-5 space-y-3 shadow-lg">
      <div className="text-xs text-mu">${station} Police Station${stationId ? ' · ' + stationId : ''}</div>
      <div><h2 id="officer-verify-title" className="font-semibold text-lg">Who is using this station account?</h2>
      <p className="text-mu text-sm">Enter your own police email and password. The system checks that you belong to this station.</p></div>
      <${Fld} l="Officer email"><input type="email" autoFocus autoComplete="off" className=${INP} value=${email} onChange=${e => { setEmail(e.target.value); setError(''); }}/><//>
      <${Fld} l="Officer password"><input type="password" autoComplete="off" className=${INP} value=${password} onChange=${e => { setPassword(e.target.value); setError(''); }}/><//>
      ${error && h`<p role="alert" className="text-red-400 text-sm border border-red-600/50 bg-red-600/10 rounded-lg px-3 py-2">${error}</p>`}
      <div className="flex gap-2 justify-end pt-1">
        <button type="button" className=${B2} disabled=${busy} onClick=${onSignOut}>Sign out</button>
        <button type="submit" className=${B1} disabled=${busy}>${busy ? 'Verifying...' : 'Verify officer'}</button>
      </div>
    </form>
  </div>`;
}
