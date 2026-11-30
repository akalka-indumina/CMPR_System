import { useEffect, useState } from 'react';
import { h } from '../../lib/h';
import { Bd } from '../../components/ui/Badge';
import { Card, Fld, Pg } from '../../components/ui/Primitives';
import { B1, B2, INP } from '../../lib/constants';
import { normalizeIdentityNumber } from '../../lib/registration';
import * as api from '../../lib/api';

const badgeColor = status => (status === 'Approved' ? 'g' : status === 'Rejected' ? 'x' : 'o');

export function RegistrationStatus({ referenceNumber, lookupToken = '', onLogin, onReapply }) {
  const [application, setApplication] = useState(null);
  const [loading, setLoading] = useState(Boolean(lookupToken));
  const [email, setEmail] = useState('');
  const [identityNumber, setIdentityNumber] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!lookupToken) {
      setLoading(false);
      return undefined;
    }
    let active = true;
    setLoading(true);
    setError('');
    api.fetchRegistrationStatus({ referenceNumber, lookupToken })
      .then(app => { if (active) { setApplication(app); setLoading(false); } })
      .catch(err => {
        if (active) {
          setApplication(null);
          setError(err instanceof Error ? err.message : 'Could not verify registration status.');
          setLoading(false);
        }
      });
    return () => { active = false; };
  }, [referenceNumber, lookupToken]);

  const verifyAndLoad = async () => {
    const trimmedEmail = email.trim().toLowerCase();
    const normalizedId = normalizeIdentityNumber(identityNumber);
    if (!trimmedEmail || !normalizedId) {
      setError('Enter both your registered email address and NIC / Driving Licence number.');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const app = await api.fetchRegistrationStatus({
        referenceNumber,
        email: trimmedEmail,
        identityNumber: normalizedId,
      });
      setApplication(app);
    } catch (err) {
      setApplication(null);
      setError(err instanceof Error ? err.message : 'Registration application not found or verification failed.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return h`<div className="min-h-screen flex items-center justify-center p-4 text-sm text-mu">Loading registration status...</div>`;
  }

  if (!application) {
    return h`<div className="min-h-screen flex items-center justify-center p-4"><div className="w-full max-w-lg space-y-4">
      <${Pg} t="Verify registration lookup" sub=${'Reference: ' + referenceNumber}/>
      <${Card}>
        <p className="text-sm text-mu mb-4">For your privacy, enter the email address and identity document number used during registration to view this application's status.</p>
        <div className="space-y-3">
          <${Fld} l="Email Address"><input type="email" className=${INP} value=${email} onChange=${e => { setEmail(e.target.value); setError(''); }}/><//>
          <${Fld} l="NIC or Driving Licence Number"><input className=${INP} autoComplete="off" value=${identityNumber} onChange=${e => { setIdentityNumber(e.target.value); setError(''); }}/><//>
        </div>
        ${error && h`<p role="alert" className="text-red-400 text-xs mt-3">${error}</p>`}
        <div className="flex flex-wrap gap-2 mt-5">
          <button type="button" className=${B1} disabled=${submitting} onClick=${verifyAndLoad}>${submitting ? 'Verifying...' : 'View status'}</button>
          <button type="button" className=${B2} onClick=${onLogin}>Back to sign in</button>
        </div>
      <//>
    </div></div>`;
  }

  const pending = application.status === 'Pending Review' || application.status === 'Resubmitted';
  const submitted = new Date(application.submittedAt).toLocaleString();
  return h`<div className="min-h-screen flex items-center justify-center p-4"><div className="w-full max-w-2xl space-y-4">
    <${Pg} t="Citizen registration status" sub="Application status"/>
    <${Card}>
      ${pending && h`<div><h1 className="font-bold text-xl text-orange-400">UNDER REVIEW</h1><p className="text-sm mt-2">Your registration application has been submitted successfully. Your identity verification is currently under review by the Super Administrator.</p></div>`}
      ${application.status === 'Approved' && h`<div><h1 className="font-bold text-xl text-green-400">APPROVED</h1><p className="text-sm mt-2">Your identity verification is approved. You can now sign in to the Citizen portal.</p></div>`}
      ${application.status === 'Rejected' && h`<div><h1 className="font-bold text-xl text-red-400">APPLICATION REJECTED</h1><p className="text-sm mt-2">Your registration application was rejected.</p></div>`}
      <div className="grid sm:grid-cols-2 gap-3 mt-5 text-sm">
        <div><div className="text-mu text-xs">Reference Number</div><div className="font-mono text-red-400">${application.referenceNumber}</div></div>
        <div><div className="text-mu text-xs">Submitted Date</div><div>${submitted}</div></div>
        <div><div className="text-mu text-xs">Current Status</div><${Bd} c=${badgeColor(application.status)} t=${application.status}/></div>
        <div><div className="text-mu text-xs">Review Result</div><div>${application.reviewedAt ? new Date(application.reviewedAt).toLocaleString() : 'Awaiting review'}</div></div>
        ${application.status === 'Rejected' && h`<div className="sm:col-span-2"><div className="text-mu text-xs">Rejection Reason</div><p className="text-red-300">${application.rejectionReason}</p></div>`}
      </div>
      <div className="flex flex-wrap gap-2 mt-5">${application.status === 'Rejected' && h`<button className=${B1} onClick=${() => onReapply(application)}>Resubmit application</button>`}${application.status === 'Approved' && h`<button className=${B1} onClick=${onLogin}>Go to sign in</button>`}<button className=${B2} onClick=${onLogin}>Back to sign in</button></div>
    <//>
  </div></div>`;
}
