import { useEffect, useState } from 'react';
import { h } from '../../lib/h';
import { Bd } from '../../components/ui/Badge';
import { Card, Pg, Sel } from '../../components/ui/Primitives';
import { Tbl } from '../../components/ui/Table';
import { INP } from '../../lib/constants';
import * as api from '../../lib/api';

// 2026-11-24T11:18:15.428Z  ->  "2026-11-24 16:48"  (Sri Lanka time, no seconds)
const LK = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Colombo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const when = iso => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso || '');
  const p = Object.fromEntries(LK.formatToParts(date).map(part => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
};

export function Audit() {
  const [logs, setLogs] = useState([]);
  const [u, su] = useState('');
  const [r, sr] = useState('');
  const [a, sa] = useState('');
  const [f, sf] = useState('');
  const [t, st] = useState('');

  // The log lives on the server (read-only here). Refresh every 10s while the tab is visible.
  useEffect(() => {
    let mounted = true;
    const load = async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const list = await api.fetchAudit();
        if (mounted) setLogs(current => (JSON.stringify(current) === JSON.stringify(list) ? current : list));
      } catch (error) { if (error.status !== 401) console.error('Audit log could not be loaded.', error); }
    };
    load();
    const onVisible = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(load, 10000);
    return () => {
      mounted = false;
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
  }, []);

  const rows = logs.map(x => ({ ...x, when: when(x.dt) }))
    .filter(x => (!u || x.user === u) && (!r || x.role === r) && (!a || x.action === a)
      && (!f || x.when.slice(0, 10) >= f) && (!t || x.when.slice(0, 10) <= t));
  const options = key => [...new Set(logs.map(x => x[key]))];

  return h`<${Pg} t="Audit Logs" sub="Read-only record of system activity"/><${Card}><div className="flex flex-wrap gap-2 mb-3"><${Sel} v=${u} set=${su} opts=${options('user')} ph="All users"/><${Sel} v=${r} set=${sr} opts=${options('role')} ph="All roles"/><${Sel} v=${a} set=${sa} opts=${options('action')} ph="All actions"/><input type="date" className=${INP + ' sm:w-auto'} value=${f} onChange=${e => sf(e.target.value)}/><input type="date" className=${INP + ' sm:w-auto'} value=${t} onChange=${e => st(e.target.value)}/></div><${Tbl} cols=${[
    ['Activity ID', x => x.id],
    ['User', x => x.user, 'user'],
    ['Role', x => x.role],
    ['Action', x => h`<${Bd} c="s" t=${x.action}/>`],
    ['Description', x => x.desc],
    ['Date and time', x => h`<span className="whitespace-nowrap font-mono tabular-nums">${x.when}</span>`, 'dt'],
  ]} rows=${rows}/><//>`;
}
