import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { h } from './lib/h';
import { CM } from './components/complaints/ComplaintModal';
import { Modal } from './components/ui/Primitives';
import { Login } from './features/auth/Login';
import { Register } from './features/auth/Register';
import { RegistrationStatus } from './features/auth/RegistrationStatus';
import { B1, B2, NAV, PORTAL_OF, RL } from './lib/constants';
import {
  clearLegacyLocalData,
  INITIAL_APP_DATA,
  loadSharedAppData,
} from './lib/appData';
import { visibleNotification } from './lib/helpers';
import * as api from './lib/api';
import { LanguageToggle } from './lib/language';
import { PAGES } from './routes/pages';
import { Ic } from './components/ui/Icon';
import { NotificationPanel } from './features/shared/Notifications';
import { OfficerVerify } from './features/station/OfficerVerify';

const THEME_STORAGE_KEY = 'pcms-demo-theme-v1';
const DATA_POLL_MS = 15000;
const COMPLAINTS_POLL_MS = 10000;
const PROFILE_COLLECTIONS = {
  admin: 'administrators',
  station: 'accounts',
  officer: 'officers',
  citizen: 'citizens',
};
const getRolePath = (role, page) => (role === 'citizen' ? `/citizen/${page}` : `/${PORTAL_OF[role]}/${role}/${page}`);
const getRoleHome = role => getRolePath(role, NAV[role][0][0]);
const getLoginPath = () => '/';
const getInitialTheme = () => {
  if (typeof window === 'undefined') return 'dark';
  try {
    return window.localStorage.getItem(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
  } catch (error) {
    console.warn('Theme preference could not be read; using dark mode.', error);
    return 'dark';
  }
};

export default function App() {
  const nav = useNavigate();
  const { pathname, search, state: locationState } = useLocation();
  const parts = pathname.split('/').filter(Boolean);
  const routeRoot = parts[0];
  const portal = import.meta.env.MODE === 'staff' ? 'staff' : 'public';
  api.setPortalMode(portal);

  const role = parts[0] === 'staff' || parts[0] === 'public' ? parts[1] : parts[0] === 'citizen' ? 'citizen' : undefined;
  const page = parts[0] === 'staff' || parts[0] === 'public' ? parts[2] : parts[0] === 'citizen' ? parts[1] : undefined;
  const isPublicLogin = pathname === '/' || pathname === '/public' || pathname === '/public/login';
  const isStaffLogin = pathname === '/staff' || pathname === '/staff/login';
  const isRegister = pathname === '/register' || pathname === '/public/register';
  const statusIndex = parts[0] === 'public' && parts[1] === 'registration-status' ? 2 : parts[0] === 'registration-status' ? 1 : -1;
  const isRegistrationStatus = statusIndex >= 0 && parts.length > statusIndex;
  const isDashboard = Boolean(NAV[role]?.some(item => item[0] === page));
  const view = isPublicLogin || isStaffLogin
    ? 'login'
    : isRegister
      ? 'register'
      : isRegistrationStatus
        ? 'registrationStatus'
        : isDashboard
          ? 'app'
          : 'notFound';

  const [data, setData] = useState(INITIAL_APP_DATA);
  const [dataLoaded, setDataLoaded] = useState(false);
  const [complaints, setComplaints] = useState([]);
  const [activeUser, setActiveUser] = useState(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [registrationDocuments, setRegistrationDocuments] = useState({});
  const [registrationReviewId, setRegistrationReviewId] = useState(null);
  const [theme, setTheme] = useState(getInitialTheme);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [m, setM] = useState(null);
  const [tt, stt] = useState(null);
  const [cf, scf] = useState(null);
  const [sb, ssb] = useState(false);
  const [officer, setOfficer] = useState(null);
  const [officerReady, setOfficerReady] = useState(false);
  const notificationRef = useRef(null);

  // Clear legacy localStorage/sessionStorage tokens and restore HttpOnly cookie session from the server.
  useEffect(() => {
    clearLegacyLocalData();
    api.setPortalMode(portal);
    let mounted = true;
    const restore = async () => {
      try {
        const serverSession = await api.fetchSession();
        if (!mounted) return;
        if (PORTAL_OF[serverSession.user.role] !== portal) {
          setActiveUser(null);
          setOfficer(null);
          setOfficerReady(true);
          setSessionReady(true);
          return;
        }
        setActiveUser({ role: serverSession.user.role, id: serverSession.user.id });
        setOfficer(serverSession.officer || null);
        setOfficerReady(true);
        setSessionReady(true);
      } catch {
        if (mounted) {
          setActiveUser(null);
          setOfficer(null);
          setOfficerReady(true);
          setSessionReady(true);
        }
      }
    };
    restore();
    return () => { mounted = false; };
  }, [portal]);

  // Refresh authenticated, role-scoped app data on sign-in, on tab focus, and on a light 15s interval.
  const refreshData = useCallback(async () => {
    if (!activeUser?.id) return;
    try {
      const sharedData = await loadSharedAppData();
      if (sharedData) {
        setData(current => (JSON.stringify(current) === JSON.stringify(sharedData) ? current : sharedData));
        setDataLoaded(true);
      }
    } catch (error) {
      if (error.status !== 401) console.error('Application data could not be refreshed.', error);
    }
  }, [activeUser?.id]);

  useEffect(() => {
    if (!activeUser?.id) {
      setData(INITIAL_APP_DATA);
      setDataLoaded(false);
      return undefined;
    }
    let mounted = true;
    const poll = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const sharedData = await loadSharedAppData();
        if (sharedData && mounted) {
          setData(current => (JSON.stringify(current) === JSON.stringify(sharedData) ? current : sharedData));
          setDataLoaded(true);
        }
      } catch (error) {
        if (mounted && error.status !== 401) console.error('Application data could not be refreshed.', error);
      }
    };
    poll();
    const onVisible = () => { if (!document.hidden) poll(); };
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(poll, DATA_POLL_MS);
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
  }, [activeUser?.id]);

  // Redirect guards once session check finishes.
  useEffect(() => {
    if (!sessionReady) return;
    if (pathname === '/public' || pathname === '/public/login' || pathname === '/staff/login' || pathname === '/staff') {
      nav('/', { replace: true });
      return;
    }
    if ((view === 'register' || view === 'registrationStatus') && portal === 'staff') {
      nav('/', { replace: true });
      return;
    }
    if (view === 'register' && pathname === '/public/register') {
      nav('/register' + search, { replace: true, state: locationState });
      return;
    }
    if (view === 'registrationStatus' && routeRoot === 'public') {
      nav('/registration-status/' + encodeURIComponent(parts[statusIndex]), { replace: true, state: locationState });
      return;
    }
    if (view === 'notFound') {
      nav('/', { replace: true });
      return;
    }
    if (view !== 'app') return;
    if (routeRoot === 'public' && role === 'citizen') {
      nav(getRolePath(role, page), { replace: true });
      return;
    }
    if (activeUser?.role === 'citizen' && portal === 'staff') {
      nav('/', { replace: true });
      return;
    }
    if (PORTAL_OF[role] !== portal) {
      if (!activeUser) nav(getLoginPath(), { replace: true });
      else if (activeUser.role === role) nav(getRoleHome(role), { replace: true });
      else nav(getRoleHome(activeUser.role), { replace: true });
      return;
    }
    if (!activeUser) nav(getLoginPath(), { replace: true });
    else if (activeUser.role !== role) nav(getRoleHome(activeUser.role), { replace: true });
  }, [activeUser, locationState, nav, page, pathname, portal, role, routeRoot, search, sessionReady, statusIndex, view]);

  const refreshComplaints = useCallback(async () => {
    try {
      const list = await api.fetchComplaints();
      setComplaints(current => (JSON.stringify(current) === JSON.stringify(list) ? current : list));
    } catch (error) {
      if (error.status !== 401) console.error('Complaints could not be refreshed.', error);
    }
  }, []);

  useEffect(() => {
    api.setUnauthorizedHandler(() => {
      setActiveUser(null);
      setOfficer(null);
    });
    return () => api.setUnauthorizedHandler(null);
  }, []);

  // Station accounts: verify whether an active officer is attached to this session.
  useEffect(() => {
    if (activeUser?.role !== 'station' || !activeUser.id) {
      setOfficer(null);
      setOfficerReady(true);
      return undefined;
    }
    let mounted = true;
    setOfficerReady(false);
    api.fetchSession()
      .then(r => { if (mounted) { setOfficer(r.officer || null); setOfficerReady(true); } })
      .catch(() => { if (mounted) { setOfficer(null); setOfficerReady(true); } });
    return () => { mounted = false; };
  }, [activeUser?.id, activeUser?.role]);

  // Load & refresh complaints on a 10s interval (paused when tab is hidden).
  useEffect(() => {
    if (!activeUser?.id || (activeUser.role === 'station' && !officer?.id)) {
      setComplaints([]);
      return undefined;
    }
    let mounted = true;
    const load = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const list = await api.fetchComplaints();
        if (mounted) setComplaints(current => (JSON.stringify(current) === JSON.stringify(list) ? current : list));
      } catch (error) {
        if (error.status === 403 && error.payload?.code === 'OFFICER_REQUIRED') {
          if (mounted) setOfficer(null);
          return;
        }
        if (error.status !== 401) console.error('Complaints could not be loaded.', error);
      }
    };
    load();
    const onVisible = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(load, COMPLAINTS_POLL_MS);
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
  }, [activeUser?.id, activeUser?.role, officer?.id]);

  useEffect(() => {
    if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme;
    try { window.localStorage.setItem(THEME_STORAGE_KEY, theme); } catch (error) { console.warn('Theme preference could not be saved.', error); }
  }, [theme]);

  useEffect(() => {
    if (!notificationOpen) return undefined;
    const closeOnOutside = event => { if (!notificationRef.current?.contains(event.target)) setNotificationOpen(false); };
    const closeOnEscape = event => { if (event.key === 'Escape') setNotificationOpen(false); };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [notificationOpen]);

  const setField = useCallback((key, update) => setData(current => {
    const value = typeof update === 'function' ? update(current[key]) : update;
    return Object.is(value, current[key]) ? current : { ...current, [key]: value };
  }), []);
  const setU = useCallback(update => setField('users', update), [setField]);
  const setCIT = useCallback(update => setField('citizens', update), [setField]);
  const setADM = useCallback(update => setField('administrators', update), [setField]);
  const setACC = useCallback(update => setField('accounts', update), [setField]);
  const setSTN = useCallback(update => setField('stations', update), [setField]);
  const setOFF = useCallback(update => setField('officers', update), [setField]);
  const setN = useCallback(update => setField('notifications', update), [setField]);
  const setAUD = useCallback(() => {}, []);
  const setRA = useCallback(update => setField('registrationApplications', update), [setField]);

  const setCurrentProfile = useCallback(async updated => {
    const res = await api.updateProfile({
      name: updated.name,
      email: updated.email,
      tel: updated.tel || '',
      addr: updated.addr || '',
      photo: updated.photo || '',
    });
    setData(current => {
      const account = current.users.find(item => item.id === activeUser?.id);
      if (!account) return current;
      const collection = PROFILE_COLLECTIONS[account.role];
      return {
        ...current,
        users: current.users.map(item => (item.id === account.id ? { ...item, email: res.email } : item)),
        [collection]: (current[collection] || []).map(item => (item.id === account.profileId ? res.profile : item)),
      };
    });
    return res;
  }, [activeUser?.id]);

  const C = complaints;
  const USERS = data.users;
  const CIT = data.citizens;
  const STNS = data.stations;
  const N = data.notifications;
  const AUD = [];
  const RA = data.registrationApplications;
  const emailFor = (accountRole, profileId) => USERS.find(item => item.role === accountRole && item.profileId === profileId)?.email || '';
  const ACC = data.accounts.map(item => {
    const stn = STNS.find(x => x.code === item.stationCode);
    return { ...item, district: stn?.district || item.district, tel: stn?.tel || item.tel || '', email: stn?.email || emailFor('station', item.id) };
  });
  const OFF = data.officers.map(item => {
    const stn = STNS.find(x => x.code === item.stationCode);
    return { ...item, district: stn?.district || item.district, email: emailFor('officer', item.id) };
  });
  const ADM = data.administrators.map(item => ({ ...item, email: emailFor('admin', item.id) }));

  const go0 = r => {
    const [a, b] = r.split('-');
    nav(a === 'login' ? '/' : a === 'register' ? '/register' : getRolePath(a, b));
    ssb(false);
    setM(null);
    setNotificationOpen(false);
  };

  const login = user => {
    setActiveUser({ role: user.role, id: user.id });
    nav(getRoleHome(user.role), { replace: true });
  };

  const logout = () => {
    api.logout();
    setActiveUser(null);
    setOfficer(null);
    setData(INITIAL_APP_DATA);
    setDataLoaded(false);
    nav('/', { replace: true });
  };

  const toast = (msg, type) => { stt({ m: msg, t: type }); setTimeout(() => stt(null), 2600); };
  const notify = () => {}; // Notifications are now generated on the server.

  const wrap = h2 => h`<div>${!isDashboard && h`<${LanguageToggle} className="fixed top-3 right-3 z-[70]"/>`}${h2}${tt && h`<div className=${'fixed bottom-4 right-4 z-[60] px-4 py-2 rounded-lg text-sm shadow-lg ' + (tt.t === 'err' ? 'bg-red-600' : 'bg-green-600') + ' text-white'}>${tt.m}</div>`}${cf && h`<${Modal} t="Please confirm" close=${() => scf(null)} w="max-w-sm"><p className="text-sm mb-4">${cf.m}</p><div className="flex justify-end gap-2"><button className=${B2} onClick=${() => scf(null)}>Cancel</button><button className=${B1} onClick=${() => { const f = cf.f; scf(null); f(); }}>Confirm</button></div><//>`}</div>`;

  const reapplyRef = new URLSearchParams(search).get('reapply') || '';

  if (!sessionReady) return h`<div className="min-h-screen flex items-center justify-center text-sm text-mu">Loading portal...</div>`;
  if (portal === 'staff' && (view === 'register' || view === 'registrationStatus')) return null;
  if (view === 'registrationStatus') {
    return wrap(h`<${RegistrationStatus} referenceNumber=${parts[statusIndex]} lookupToken=${locationState?.lookupToken || ''} onLogin=${() => go0('login-public')} onReapply=${item => nav('/register?reapply=' + encodeURIComponent(item.referenceNumber), { state: { prefill: item.prefill || null, rejectionReason: item.rejectionReason || '' } })}/>`);
  }
  if (view === 'register') {
    return wrap(h`<${Register} go=${go0} toast=${toast} reapplyRef=${reapplyRef} reapplyPrefill=${locationState?.prefill || null} reapplyReason=${locationState?.rejectionReason || ''} onSubmitted=${(ref, token) => nav('/registration-status/' + encodeURIComponent(ref), { state: { lookupToken: token } })}/>`);
  }
  if (view === 'login') {
    return wrap(h`<${Login} portal=${portal} go=${go0} onLogin=${login} onStatus=${(reference, token) => nav('/registration-status/' + encodeURIComponent(reference), { state: { lookupToken: token } })} toast=${toast}/>`);
  }
  if (!activeUser || activeUser.role !== role || PORTAL_OF[role] !== portal) return null;
  if (!dataLoaded) return h`<div className="min-h-screen flex items-center justify-center text-sm text-mu">Loading portal data...</div>`;

  const authUser = USERS.find(item => item.id === activeUser.id && item.role === role);
  const profileCollection = PROFILE_COLLECTIONS[role];
  const profile = authUser && (data[profileCollection] || []).find(item => item.id === authUser.profileId);
  const user = profile ? { ...profile, email: authUser.email } : null;
  if (!user) return null;

  const act = async (id, action, payload = {}) => {
    try {
      const updated = await api.complaintAction(id, { action, ...payload });
      setComplaints(cs => cs.map(c => (c.id === id ? updated : c)));
      refreshData();
      toast(id + ': ' + updated.status);
      return true;
    } catch (error) {
      toast(error.message, 'err');
      if (error.status === 403 && error.payload?.code === 'OFFICER_REQUIRED') {
        setOfficer(null);
      }
      if (error.status === 404 || error.status === 409) refreshComplaints();
      return false;
    }
  };

  const S = {
    role, user, officer, C, setC: setComplaints, refreshComplaints, refreshData,
    OFF, setOFF, ACC, setACC, STN: STNS, setSTN, AUD, setAUD, N, setN,
    USERS, CIT, ADM, setU, setCIT, setADM, setProfile: setCurrentProfile,
    RA, setRA, registrationDocuments, setRegistrationDocuments,
    registrationReviewId, setRegistrationReviewId, setM, toast, notify, act,
    ask: (msg, f) => scf({ m: msg, f }), go: p => go0(role + '-' + p),
  };
  const P = PAGES[role][page];
  const unread = N.filter(n => visibleNotification(n, role, user, C) && !n.read).length;

  return wrap(h`<div className="min-h-screen flex">${sb && h`<div className="fixed inset-0 bg-black/60 z-30 lg:hidden" onClick=${() => ssb(false)}></div>`}
  <aside className=${'fixed lg:sticky top-0 h-screen z-40 w-64 shrink-0 bg-sb border-r border-bd flex flex-col transition-transform ' + (sb ? '' : '-translate-x-full lg:translate-x-0')}><div className="p-4 flex items-center gap-2 border-b border-bd"><div className="w-8 h-8 rounded-lg bg-pr flex items-center justify-center"><${Ic} n="shield" s=${18}/></div><div className="text-xs font-semibold leading-tight">Police Complaint<br/>Management System</div></div><nav className="flex-1 overflow-y-auto p-2 space-y-1">${NAV[role].map(([k, l, i]) => h`<button key=${k} onClick=${() => S.go(k)} className=${'w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm text-left ' + (k === page ? 'bg-pr text-white' : 'text-mu hover:bg-ip hover:text-tx')}><${Ic} n=${i}/>${l}</button>`)}</nav><button onClick=${logout} className="m-2 flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm text-mu hover:bg-ip"><${Ic} n="logout"/>Logout</button></aside>
  <div className="flex-1 min-w-0"><header className="sticky top-0 z-20 bg-bg/90 backdrop-blur border-b border-bd flex items-center justify-between px-4 py-3"><div className="flex items-center gap-3"><button className="lg:hidden p-1" onClick=${() => ssb(true)}><${Ic} n="menu"/></button><div className="text-sm"><b>${user.name}</b> <span className="text-mu">· ${RL[role]}</span>${role === 'station' && officer && h`<span className="text-mu"> · Officer: <b className="text-tx">${officer.name}</b> <button type="button" className="ml-1 text-pr hover:underline text-xs" onClick=${() => { api.clearOfficer().catch(() => {}); setOfficer(null); }}>Switch officer</button></span>`}</div></div><div className="flex items-center gap-1"><${LanguageToggle}/><div className="relative" ref=${notificationRef}><button type="button" aria-label="Notifications" aria-expanded=${notificationOpen} aria-controls="notification-panel" title="Notifications" className="relative p-2 text-mu hover:text-tx rounded-lg hover:bg-ip" onClick=${() => setNotificationOpen(open => !open)}><${Ic} n="bell"/>${unread > 0 && h`<span className="absolute -top-0.5 -right-0.5 bg-pr text-[10px] rounded-full w-4 h-4 flex items-center justify-center">${unread}</span>`}</button>${notificationOpen && h`<${NotificationPanel} S=${S} onClose=${() => setNotificationOpen(false)}/>`}</div><button type="button" aria-label=${theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} title=${theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} className="p-2 text-mu hover:text-tx rounded-lg hover:bg-ip" onClick=${() => setTheme(current => (current === 'dark' ? 'light' : 'dark'))}><${Ic} n=${theme === 'dark' ? 'sun' : 'moon'}/></button></div></header><main className="p-4 lg:p-6"><${P} S=${S}/></main></div>${m && h`<${CM} S=${S} id=${m}/>`}${role === 'station' && officerReady && !officer && h`<${OfficerVerify} station=${user.station} stationId=${user.id} onVerified=${o => { setOfficer(o); toast('Verified: ' + o.name); }} onSignOut=${logout}/>`}</div>`);
}
