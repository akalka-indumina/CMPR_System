import { useEffect, useState } from 'react';
import { h } from '../../lib/h';
import { Card, Fld, Pg, Sel } from '../../components/ui/Primitives';
import { APP_VERSION, B1, B2, getTodayISO, INP } from '../../lib/constants';
import { useLanguage } from '../../lib/languageContext';
import { checkPassword } from '../../lib/stationAccounts';
import { PasswordStrength } from '../../components/ui/PasswordStrength';
import * as api from '../../lib/api';

const TIME_ZONES = ['Asia/Colombo', 'UTC'];

export function Settings({ S }) {
  const { language, setLanguage } = useLanguage();
  const [tab, setTab] = useState('System profile');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [profile, setProfile] = useState({
    systemName: 'Integrated Community Safety and Police Complaint Management System',
    organisation: 'Sri Lanka Police',
    timeZone: 'Asia/Colombo',
  });
  const [notif, setNotif] = useState({ email: true, sms: false, digest: true });
  const [systemInfo, setSystemInfo] = useState({
    version: APP_VERSION,
    storage: 'MongoDB via Express API',
    updatedAt: getTodayISO(),
  });
  const [pwForm, setPwForm] = useState({ current: '', next: '', confirm: '' });

  const tabs = ['System profile', 'General', 'Notifications', 'Password', 'System info'];

  useEffect(() => {
    let mounted = true;
    api.fetchSettings()
      .then(res => {
        if (!mounted) return;
        if (res.settings) {
          setProfile({
            systemName: res.settings.systemName,
            organisation: res.settings.organisation,
            timeZone: res.settings.timeZone || 'Asia/Colombo',
          });
          setNotif({
            email: Boolean(res.settings.notifications?.email),
            sms: Boolean(res.settings.notifications?.sms),
            digest: Boolean(res.settings.notifications?.digest),
          });
        }
        if (res.systemInfo) {
          setSystemInfo({
            version: res.systemInfo.version || APP_VERSION,
            storage: res.systemInfo.storage || 'MongoDB via Express API',
            updatedAt: res.systemInfo.updatedAt || res.systemInfo.serverDate || getTodayISO(),
          });
        }
      })
      .catch(error => {
        if (mounted && error.status !== 401) S.toast(error.message || 'Could not load settings.', 'err');
      })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, []);

  const persistSettings = async (payload, successMessage) => {
    setSaving(true);
    try {
      const res = await api.saveSettings(payload);
      if (res.systemInfo) setSystemInfo(res.systemInfo);
      S.toast(successMessage);
    } catch (error) {
      S.toast(error.message || 'Could not save settings.', 'err');
    } finally {
      setSaving(false);
    }
  };

  const changePassword = async () => {
    if (!pwForm.current) { S.toast('Enter your current password.', 'err'); return; }
    if (!checkPassword(pwForm.next).strong) {
      S.toast('New password does not meet strength requirements.', 'err');
      return;
    }
    if (pwForm.next !== pwForm.confirm) { S.toast('Passwords do not match.', 'err'); return; }
    setSaving(true);
    try {
      await api.changePassword(pwForm.current, pwForm.next);
      setPwForm({ current: '', next: '', confirm: '' });
      S.toast('Password changed. Other active sessions were signed out.');
    } catch (error) {
      S.toast(error.message || 'Could not change password.', 'err');
    } finally {
      setSaving(false);
    }
  };

  const formattedUpdated = systemInfo.updatedAt && systemInfo.updatedAt.includes('T')
    ? new Date(systemInfo.updatedAt).toLocaleString()
    : systemInfo.updatedAt || getTodayISO();

  return h`<${Pg} t="Settings" sub="Manage system configuration and administrator security"/>
    <div className="flex gap-2 flex-wrap mb-3">${tabs.map(x => h`<button key=${x} className=${tab === x ? B1 : B2} onClick=${() => setTab(x)}>${x}</button>`)}</div>
    <${Card}>
      ${loading && tab !== 'Password' && tab !== 'System info'
        ? h`<p className="text-sm text-mu">Loading settings...</p>`
        : h`
          ${tab === 'System profile' && h`<div className="grid sm:grid-cols-2 gap-3">
            <${Fld} l="System name"><input className=${INP} value=${profile.systemName} onChange=${e => setProfile(p => ({ ...p, systemName: e.target.value }))}/><//>
            <${Fld} l="Organisation"><input className=${INP} value=${profile.organisation} onChange=${e => setProfile(p => ({ ...p, organisation: e.target.value }))}/><//>
            <div><button className=${B1} disabled=${saving} onClick=${() => persistSettings({ systemName: profile.systemName, organisation: profile.organisation }, 'System profile saved')}>${saving ? 'Saving...' : 'Save changes'}</button></div>
          </div>`}
          ${tab === 'General' && h`<div className="grid sm:grid-cols-2 gap-3">
            <${Fld} l="Language"><${Sel} v=${language === 'si' ? 'Sinhala' : 'English'} set=${value => setLanguage(value === 'Sinhala' ? 'si' : 'en')} opts=${['English', 'Sinhala']}/><//>
            <${Fld} l="Time zone"><${Sel} v=${profile.timeZone} set=${value => setProfile(p => ({ ...p, timeZone: value }))} opts=${TIME_ZONES}/><//>
            <div><button className=${B1} disabled=${saving} onClick=${() => persistSettings({ timeZone: profile.timeZone }, 'General settings saved')}>${saving ? 'Saving...' : 'Save changes'}</button></div>
          </div>`}
          ${tab === 'Notifications' && h`<div className="space-y-3">
            ${[['email', 'Email alerts'], ['sms', 'SMS alerts'], ['digest', 'Daily digest']].map(([k, l]) => h`<label key=${k} className="flex items-center gap-2 text-sm"><input type="checkbox" checked=${notif[k]} onChange=${() => setNotif(cur => ({ ...cur, [k]: !cur[k] }))}/>${l}</label>`)}
            <button className=${B1} disabled=${saving} onClick=${() => persistSettings({ notifications: notif }, 'Notification preferences saved')}>${saving ? 'Saving...' : 'Save preferences'}</button>
          </div>`}
          ${tab === 'Password' && h`<div className="max-w-sm space-y-3">
            <${Fld} l="Current password"><input type="password" autoComplete="current-password" className=${INP} value=${pwForm.current} onChange=${e => setPwForm(p => ({ ...p, current: e.target.value }))}/><//>
            <${Fld} l="New password"><input type="password" autoComplete="new-password" className=${INP} value=${pwForm.next} onChange=${e => setPwForm(p => ({ ...p, next: e.target.value }))}/><//>
            <${Fld} l="Confirm new password"><input type="password" autoComplete="new-password" className=${INP} value=${pwForm.confirm} onChange=${e => setPwForm(p => ({ ...p, confirm: e.target.value }))}/><//>
            <${PasswordStrength} value=${pwForm.next}/>
            <button className=${B1} disabled=${saving} onClick=${changePassword}>${saving ? 'Updating...' : 'Change password'}</button>
          </div>`}
          ${tab === 'System info' && h`<div className="space-y-1 text-sm">${[
            ['Version', systemInfo.version],
            ['Data storage', systemInfo.storage],
            ['Last updated', formattedUpdated],
          ].map(x => h`<div key=${x[0]} className="flex justify-between border-b border-bd py-1"><span className="text-mu">${x[0]}</span><span>${x[1]}</span></div>`)}</div>`}
        `}
    <//>`;
}
