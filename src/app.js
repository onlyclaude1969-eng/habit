import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { LocalNotifications } from '@capacitor/local-notifications';
import { App } from '@capacitor/app';
import { makeClient, WEEKDAYS, HINTS } from './notion.js';

// ---------- helpers ----------
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const iso = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const addDays = (s, n) => { const d = new Date(s + 'T12:00:00'); d.setDate(d.getDate() + n); return iso(d); };
const todayIso = () => iso(new Date());
const wd = s => WEEKDAYS[(new Date(s + 'T12:00:00').getDay() + 6) % 7]; // 'Mo'..'So'
const dayNum = s => Math.round(new Date(s + 'T12:00:00').getTime() / 864e5);
const fmtDate = s => { const [y, m, d] = s.split('-'); return d + '.' + m + '.' + y; };
const native = Capacitor.isNativePlatform();

async function load(key, def) { try { const { value } = await Preferences.get({ key }); return value ? JSON.parse(value) : def; } catch (e) { return def; } }
async function save(key, val) { try { await Preferences.set({ key, value: JSON.stringify(val) }); } catch (e) { } }

// ---------- state ----------
let cfg = { token: '', habitDb: '', logDb: '' };
let habits = [], log = {}, queue = {}, slots = {}, history = {}, histAt = 0, view = 'today';
let sel = todayIso(), notion = null, syncing = false, lastSync = 0, schemaOk = false;
const CHANNELS = { Laut: { id: 'h_laut', name: 'Laut (Ton + Pop-up)', importance: 5 }, Normal: { id: 'h_normal', name: 'Normal (Ton)', importance: 3 }, Leise: { id: 'h_leise', name: 'Leise (ohne Ton)', importance: 2 } };

function toast(t, err) {
  const el = $('toast'); el.textContent = t; el.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.className = 'toast'; }, 3500);
}

// ---------- domain ----------
const isDone = (h, d) => !!(log[h.id + '|' + d] && log[h.id + '|' + d].done);
function dueOn(h, d) {
  if (!h.active) return false;
  if (h.interval) return isDone(h, d) || (!!h.next && d >= h.next && d <= todayIso());
  return h.days.includes(wd(d));
}
function streak(h) {
  let n = 0, d = todayIso(); if (!isDone(h, d)) d = addDays(d, -1);
  for (let i = 0; i < 120; i++) { if (!dueOn(h, d)) { d = addDays(d, -1); continue; } if (!isDone(h, d)) break; n++; d = addDays(d, -1); }
  return n;
}
const sorted = () => habits.filter(h => h.active).sort((a, b) => (a.time || '99').localeCompare(b.time || '99') || a.order - b.order);

// ---------- statistics ----------
// All done dates of a habit: full history from Notion, overridden by the fresher recent log.
function doneDates(h) {
  const set = new Set(history[h.id] || []);
  const cut = addDays(todayIso(), -120);
  for (const d of [...set]) if (d >= cut && !isDone(h, d)) set.delete(d);
  for (const k of Object.keys(log)) { const [hid, d] = k.split('|'); if (hid === h.id && log[k].done) set.add(d); }
  return [...set].sort();
}
function stats(h) {
  const dates = doneDates(h), set = new Set(dates), today = todayIso();
  const out = { total: dates.length, first: dates[0] || '', last: dates[dates.length - 1] || '', streak: 0, best: 0, rate: null };
  if (h.interval) return out;
  const isDue = d => h.days.includes(wd(d));
  let run = 0;
  if (dates.length) for (let d = dates[0]; d <= today; d = addDays(d, 1)) {
    if (!isDue(d)) continue;
    if (set.has(d)) { run++; out.best = Math.max(out.best, run); } else if (d < today) run = 0;
  }
  out.streak = streak(h);
  const start = dates[0] && dates[0] > addDays(today, -29) ? dates[0] : addDays(today, -29);
  let due = 0, done = 0;
  for (let d = start; d <= today; d = addDays(d, 1)) { if (!isDue(d)) continue; if (d === today && !set.has(d)) continue; due++; if (set.has(d)) done++; }
  out.rate = due ? Math.round(done / due * 100) : null;
  return out;
}
const schedText = h => h.interval ? 'alle ' + h.interval + ' Tage' : (h.days.length === 7 ? 'täglich' : h.days.join(' · '));
const hintIcon = h => h.hint === 'Aus' ? '🔕' : h.hint === 'Leise' ? '🔈' : h.hint === 'Normal' ? '🔉' : '🔊';

function renderAll() {
  $('title').textContent = 'Alle';
  $('sub').textContent = sorted().length + ' aktiv' + (habits.some(h => !h.active) ? ' · ' + habits.filter(h => !h.active).length + ' pausiert' : '');
  $('ring').hidden = true;
  const act = sorted(), paused = habits.filter(h => !h.active).sort((a, b) => a.name.localeCompare(b.name));
  const card = h => { const st = stats(h);
    const nums = h.interval
      ? `<span><b>${st.total}×</b> gesamt</span><span>${st.last ? 'zuletzt ' + fmtDate(st.last) : 'noch nie'}</span><span>${h.next ? 'fällig ' + fmtDate(h.next) : ''}</span>`
      : `<span><b>${st.total}×</b> gesamt</span><span><b>${st.rate === null ? '–' : st.rate + '%'}</b> 30 Tage</span><span><b>${st.streak}</b> Serie · ${st.best} Rekord</span>`;
    return `<li class="all${h.active ? '' : ' off'}"><button class="info" data-detail="${h.id}"><span class="n">${esc(h.icon)} ${esc(h.name)}</span>
      <span class="m">${esc(h.time || '–')} · ${esc(schedText(h))} · <span class="k ${h.art === 'Aufgabe' ? 'a' : 'h'}">${esc(h.art)}</span> · ${hintIcon(h)}</span>
      <span class="nums">${nums}</span></button></li>`; };
  $('allList').innerHTML = act.length ? act.map(card).join('') : '<li class="empty">Noch keine Gewohnheiten. Tippe auf +.</li>';
  $('pausedList').innerHTML = paused.map(card).join('');
  $('pausedBox').hidden = !paused.length;
  $('histNote').textContent = histAt ? 'Verlauf vollständig geladen · ' + new Date(histAt).toLocaleDateString('de-DE') : 'Lade gesamten Verlauf …';
}

function openDetail(h) {
  const st = stats(h), set = new Set(doneDates(h)), today = todayIso();
  $('dTitle').textContent = (h.icon ? h.icon + ' ' : '') + h.name;
  $('dSub').textContent = (h.time || '–') + ' · ' + schedText(h) + ' · ' + h.art + (h.active ? '' : ' · pausiert');
  const tiles = h.interval
    ? [[st.total + '×', 'gesamt'], [st.last ? fmtDate(st.last) : '–', 'zuletzt'], [h.next ? fmtDate(h.next) : '–', 'nächstes Mal']]
    : [[st.total + '×', 'gesamt'], [st.rate === null ? '–' : st.rate + '%', 'letzte 30 Tage'], [String(st.streak), 'Serie jetzt'], [String(st.best), 'beste Serie']];
  $('dTiles').innerHTML = tiles.map(([a, b]) => `<div><b>${esc(a)}</b><span>${esc(b)}</span></div>`).join('');
  // 16-week heatmap, columns = weeks (Mon..Sun rows)
  const weeks = 16, todayIdx = (new Date(today + 'T12:00:00').getDay() + 6) % 7;
  const start = addDays(today, -todayIdx - (weeks - 1) * 7);
  let cells = '';
  for (let r = 0; r < 7; r++) for (let c = 0; c < weeks; c++) {
    const d = addDays(start, c * 7 + r);
    const cls = d > today ? 'f' : set.has(d) ? 'y' : (!st.first || d < st.first) ? 'x' : (!h.interval && h.days.includes(wd(d))) ? 'n' : 'x';
    cells += `<i class="${cls}" style="grid-row:${r + 1};grid-column:${c + 1}" title="${d}"></i>`;
  }
  $('dHeat').innerHTML = cells;
  // months
  const months = [];
  for (let i = 5; i >= 0; i--) { const x = new Date(); x.setDate(1); x.setMonth(x.getMonth() - i); months.push(x.getFullYear() + '-' + pad(x.getMonth() + 1)); }
  const counts = months.map(m => [...set].filter(d => d.startsWith(m)).length), max = Math.max(1, ...counts);
  const MN = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez'];
  $('dMonths').innerHTML = months.map((m, i) => `<div class="mrow"><span>${MN[+m.slice(5) - 1]} ${m.slice(2, 4)}</span><div class="bar"><i style="width:${counts[i] / max * 100}%"></i></div><b>${counts[i]}</b></div>`).join('');
  $('dFirst').textContent = st.first ? 'Erster Eintrag: ' + fmtDate(st.first) : 'Noch keine Einträge.';
  $('dEdit').dataset.id = h.id;
  $('detail').showModal();
}

async function loadHistory(force) {
  if (!notion || (!force && histAt && Date.now() - histAt < 6 * 3600e3)) { renderAll(); return; }
  renderAll();
  try {
    const all = await notion.log(cfg.logDb, '2000-01-01');
    const h = {};
    for (const k of Object.keys(all)) { if (!all[k].done) continue; const [hid, d] = k.split('|'); (h[hid] = h[hid] || []).push(d); }
    history = h; histAt = Date.now(); await save('history', { history, histAt });
  } catch (e) { if (e.code !== 'offline') toast('Verlauf: ' + e.message, true); }
  if (view === 'all') renderAll();
}

function setView(v) {
  view = v;
  $('todayView').hidden = v !== 'today'; $('allView').hidden = v !== 'all';
  for (const b of $('tabs').children) b.classList.toggle('on', b.dataset.view === v);
  if (v === 'all') loadHistory(); else render();
}

// ---------- render ----------
function render() {
  if (view === 'all') { renderAll(); return; }
  $('ring').hidden = false;
  const today = todayIso(), dd = new Date(sel + 'T12:00:00');
  $('title').textContent = sel === today ? 'Heute' : wd(sel) + ', ' + dd.getDate() + '.' + (dd.getMonth() + 1) + '.';
  let s = '';
  for (let i = 6; i >= 0; i--) {
    const d = addDays(today, -i), x = new Date(d + 'T12:00:00');
    const due = sorted().filter(h => dueOn(h, d)), full = due.length && due.every(h => isDone(h, d));
    s += `<button class="day${d === sel ? ' sel' : ''}" data-d="${d}"><small>${wd(d)}</small><span>${x.getDate()}</span><i class="${full ? 'full' : ''}"></i></button>`;
  }
  $('days').innerHTML = s;

  const items = sorted().filter(h => dueOn(h, sel)), done = items.filter(h => isDone(h, sel)).length;
  const p = items.length ? Math.round(done / items.length * 100) : 0;
  $('arc').setAttribute('stroke-dasharray', p + ' 100');
  $('pct').textContent = items.length ? done + '/' + items.length : '–';
  const pending = Object.keys(queue).length;
  $('sub').textContent = (items.length ? (done === items.length ? 'Alles erledigt' : (items.length - done) + ' offen') : 'Nichts fällig')
    + (pending ? ' · ' + pending + ' noch nicht gespeichert' : '');
  $('list').innerHTML = items.length ? items.map(h => {
    const ok = isDone(h, sel);
    const extra = h.interval ? 'alle ' + h.interval + ' Tage' : (h.days.length === 7 ? 'täglich' : h.days.join(' · '));
    return `<li class="${ok ? 'ok' : ''}"><button class="t" data-edit="${h.id}">${esc(h.time || '–')}</button>
      <button class="info" data-edit="${h.id}"><span class="n">${esc(h.icon)} ${esc(h.name)}</span><span class="m"><span class="k ${h.art === 'Aufgabe' ? 'a' : 'h'}">${esc(h.art)}</span> · ${esc(extra)}${h.hint && h.hint !== 'Laut' ? ' · ' + (h.hint === 'Aus' ? '🔕' : h.hint === 'Leise' ? '🔈' : '🔉') : ''}</span></button>
      <button class="chk" data-id="${h.id}" aria-label="${esc(h.name)} ${ok ? 'rückgängig' : 'abhaken'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button></li>`;
  }).join('') : '<li class="empty">Für diesen Tag ist nichts geplant.</li>';

  const week = []; for (let i = 6; i >= 0; i--) week.push(addDays(today, -i));
  const rows = sorted().filter(h => !h.interval);
  $('grid').innerHTML = rows.length ? rows.map(h => `<div class="row"><div class="nm">${esc(h.name)}</div>${week.map(d => `<div class="dot ${!dueOn(h, d) ? 'x' : isDone(h, d) ? 'y' : ''}"></div>`).join('')}<div class="st">${streak(h)}</div></div>`).join('') : '<div class="empty">Noch keine Gewohnheiten.</div>';
  const intv = sorted().filter(h => h.interval);
  $('later').innerHTML = intv.map(h => `<div class="row2"><span>${esc(h.icon)} ${esc(h.name)}</span><span>${h.next ? 'fällig ' + fmtDate(h.next) : 'kein Datum'}</span></div>`).join('');
  $('laterBox').hidden = !intv.length;
}

// ---------- sync ----------
async function persist() { await save('habits', habits); await save('log', log); await save('queue', queue); await save('slots', slots); }

async function flush() {
  for (const key of Object.keys(queue)) {
    const want = queue[key], [hid, date] = key.split('|');
    const h = habits.find(x => x.id === hid); if (!h) { delete queue[key]; continue; }
    const e = log[key];
    if (e && e.id) await notion.setLog(e.id, want);
    else { const id = await notion.createLog(cfg.logDb, h, date, want); log[key] = { id, done: want }; }
    delete queue[key];
  }
}

async function sync(quiet) {
  if (!notion || syncing) return; syncing = true;
  try {
    if (!schemaOk) { await notion.ensureSchema(cfg.habitDb); schemaOk = true; }
    await flush();
    const [hs, lg] = await Promise.all([notion.habits(cfg.habitDb), notion.log(cfg.logDb, addDays(todayIso(), -120))]);
    habits = hs;
    for (const k of Object.keys(queue)) { lg[k] = { id: (lg[k] && lg[k].id) || (log[k] && log[k].id) || '', done: queue[k] }; }
    log = lg; lastSync = Date.now();
    await persist(); render(); await reschedule();
    if (!quiet) toast('Mit Notion abgeglichen');
  } catch (e) {
    if (e.status === 401) { toast('Notion-Schlüssel ungültig. Bitte in den Einstellungen neu eingeben.', true); }
    else if (!quiet || e.code !== 'offline') toast((e.code === 'offline' ? 'Offline – Änderungen werden später gespeichert' : 'Notion: ' + e.message), e.code !== 'offline');
    await persist(); render();
  } finally { syncing = false; }
}

async function setDone(hid, date, want) {
  const h = habits.find(x => x.id === hid); if (!h) return;
  const key = hid + '|' + date;
  log[key] = { id: log[key] ? log[key].id : '', done: want };
  queue[key] = want;
  if (h.interval && want) { h.next = addDays(date, h.interval); if (notion) { try { await notion.setNext(h.id, h.next); } catch (e) { } } toast('Nächstes Mal: ' + fmtDate(h.next)); }
  await persist(); render();
  try { await cancelFor(h, date); } catch (e) { }
  sync(true);
}

// ---------- notifications ----------
function slotOf(hid) {
  if (slots[hid] === undefined) { const used = new Set(Object.values(slots)); let i = 0; while (used.has(i)) i++; slots[hid] = i; }
  return slots[hid];
}
const notifId = (hid, date) => (dayNum(date) % 20000) * 100 + slotOf(hid);

async function setupNotifications() {
  if (!native) return;
  try {
    for (const c of Object.values(CHANNELS)) await LocalNotifications.createChannel({ ...c, visibility: 1, vibration: c.importance >= 3 });
    try { await LocalNotifications.deleteChannel({ id: 'habits' }); } catch (e) { }
    await LocalNotifications.registerActionTypes({ types: [{ id: 'HABIT', actions: [{ id: 'done', title: 'Erledigt ✓' }, { id: 'snooze', title: 'In 15 Min.' }] }] });
    await LocalNotifications.addListener('localNotificationActionPerformed', async ev => {
      const x = (ev.notification && ev.notification.extra) || {};
      if (!x.hid) return;
      if (ev.actionId === 'done') { await setDone(x.hid, x.date, true); toast('Abgehakt: ' + (ev.notification.title || '')); }
      else if (ev.actionId === 'snooze') {
        await LocalNotifications.schedule({ notifications: [{ ...ev.notification, id: notifId(x.hid, x.date) + 50, schedule: { at: new Date(Date.now() + 15 * 60e3), allowWhileIdle: true } }] });
        toast('Erinnere in 15 Minuten');
      } else { sel = x.date; render(); }
    });
  } catch (e) { console.warn(e); }
}

async function cancelFor(h, date) {
  if (!native) return;
  const id = notifId(h.id, date);
  await LocalNotifications.cancel({ notifications: [{ id }, { id: id + 50 }] });
  try { await LocalNotifications.removeDeliveredNotifications({ notifications: [{ id }, { id: id + 50 }] }); } catch (e) { }
}

async function reschedule() {
  if (!native) return;
  try {
    const perm = await LocalNotifications.checkPermissions();
    if (perm.display !== 'granted') { const r = await LocalNotifications.requestPermissions(); if (r.display !== 'granted') { $('permWarn').hidden = false; return; } }
    $('permWarn').hidden = true;
    const pend = await LocalNotifications.getPending();
    const old = pend.notifications.filter(n => n.id % 100 < 50).map(n => ({ id: n.id }));
    if (old.length) await LocalNotifications.cancel({ notifications: old });
    const now = Date.now(), list = [];
    for (let i = 0; i < 14; i++) {
      const d = addDays(todayIso(), i);
      for (const h of sorted()) {
        if (!h.time || !/^\d{1,2}:\d{2}$/.test(h.time)) continue;
        const due = h.interval ? (!!h.next && d >= h.next) : h.days.includes(wd(d));
        if (!due || isDone(h, d) || h.hint === 'Aus') continue;
        const [hh, mm] = h.time.split(':').map(Number);
        const at = new Date(d + 'T12:00:00'); at.setHours(hh, mm, 0, 0);
        if (at.getTime() <= now) continue;
        list.push({ id: notifId(h.id, d), title: (h.icon ? h.icon + ' ' : '') + h.name, body: h.art === 'Aufgabe' ? 'Aufgabe fällig' : 'Zeit für deine Gewohnheit',
          channelId: (CHANNELS[h.hint] || CHANNELS.Laut).id, actionTypeId: 'HABIT', extra: { hid: h.id, date: d }, smallIcon: 'ic_stat_habit', schedule: { at, allowWhileIdle: true } });
      }
    }
    for (let i = 0; i < list.length; i += 50) await LocalNotifications.schedule({ notifications: list.slice(i, i + 50) });
    await persist();
  } catch (e) { console.warn('reschedule', e); }
}

// ---------- editor ----------
const EMOJIS = ['🙏','📖','✝️','⛪','🕯️','🎵','💊','💧','🧪','🩺','❤️','🫀','🏃','🚶','🥾','🚴','🏋️','🧘','🛌','😴','🥗','🍎','🫖','🚭','🌱','🌳','🪴','🐔','🐐','🐕','🧹','🧺','🔧','🚗','🔥','🧱','📚','✍️','🗣️','🇮🇹','💻','📧','💰','📞','👨‍👩‍👧','🤝','☀️','🌙','⏰','✅','⭐','🎯'];
const HINT_NOTES = { Laut: 'Ton, Vibration und Pop-up oben auf dem Bildschirm.', Normal: 'Ton, nur in der Benachrichtigungsleiste.', Leise: 'Ohne Ton, nur in der Leiste.', Aus: 'Keine Erinnerung – nur in der Liste zum Abhaken.' };
let editing = null;
function openEditor(h) {
  editing = h ? { ...h } : { id: '', name: '', art: 'Gewohnheit', days: [...WEEKDAYS], time: '08:00', interval: 0, next: '', active: true, icon: '', order: habits.length + 1, hint: 'Laut' };
  $('fEmojis').innerHTML = EMOJIS.map(e => `<button type="button" class="${editing.icon === e ? 'on' : ''}" data-emoji="${e}">${e}</button>`).join('');
  $('fHint').innerHTML = HINTS.map(x => `<button type="button" class="chip${(editing.hint || 'Laut') === x ? ' on' : ''}" data-hint="${x}">${x}</button>`).join('');
  $('edTitle').textContent = h ? 'Bearbeiten' : 'Neu';
  $('fName').value = editing.name; $('fIcon').value = editing.icon; $('fTime').value = editing.time;
  $('fArt').value = editing.art; $('fMode').value = editing.interval ? 'interval' : 'days';
  $('fInterval').value = editing.interval || 90; $('fNext').value = editing.next || todayIso();
  $('fDays').innerHTML = WEEKDAYS.map(d => `<button type="button" class="chip${editing.days.includes(d) ? ' on' : ''}" data-day="${d}">${d}</button>`).join('');
  $('hintNote').textContent = HINT_NOTES[editing.hint || 'Laut'];
  $('delBtn').hidden = !h; $('delBtn').textContent = h && !h.active ? 'Aktivieren' : 'Pausieren';
  modeUI(); $('editor').showModal();
}
function modeUI() { const iv = $('fMode').value === 'interval'; $('daysBox').hidden = iv; $('intBox').hidden = !iv; }
async function saveEditor(e) {
  e.preventDefault();
  const hb = $('fHint').querySelector('.on');
  const h = { ...editing, name: $('fName').value.trim(), icon: $('fIcon').value.trim(), time: $('fTime').value, art: $('fArt').value, hint: hb ? hb.dataset.hint : 'Laut' };
  if (!h.name) { toast('Bitte einen Namen eingeben', true); return; }
  if ($('fMode').value === 'interval') { h.interval = Math.max(1, Number($('fInterval').value) || 1); h.next = $('fNext').value; h.days = []; }
  else { h.interval = 0; h.next = ''; h.days = [...$('fDays').querySelectorAll('.on')].map(b => b.dataset.day); if (!h.days.length) { toast('Mindestens einen Tag wählen', true); return; } }
  $('saveBtn').disabled = true;
  try {
    const saved = h.id ? await notion.updateHabit(h) : await notion.createHabit(cfg.habitDb, h);
    habits = habits.filter(x => x.id !== saved.id).concat(saved);
    $('editor').close(); await persist(); render(); await reschedule(); toast('Gespeichert');
  } catch (err) { toast('Konnte nicht speichern: ' + err.message, true); }
  $('saveBtn').disabled = false;
}
async function archiveHabit() {
  if (!editing || !editing.id) return;
  const want = !editing.active;
  try {
    const saved = await notion.updateHabit({ ...editing, active: want });
    habits = habits.filter(x => x.id !== saved.id).concat(saved);
    $('editor').close(); await persist(); render(); await reschedule();
    toast(want ? 'Wieder aktiv' : 'Pausiert – unter „Alle“ wieder aktivierbar');
  } catch (err) { toast(err.message, true); }
}

// ---------- setup ----------
function showSetup(step) {
  $('main').hidden = true; $('addBtn').hidden = true; $('setup').hidden = false;
  for (const s of ['stToken', 'stPick']) $(s).hidden = s !== step;
}
async function connect(e) {
  e.preventDefault();
  const token = $('tokenIn').value.trim(); if (!token) return;
  $('connBtn').disabled = true; $('setupMsg').textContent = 'Verbinde …';
  try {
    const c = makeClient(token); await c.me();
    const found = await c.findDatabases();
    if (found.habitDb && found.logDb) { await finishSetup(token, found); return; }
    const pages = await c.listPages();
    if (!pages.length) { $('setupMsg').textContent = 'Der Schlüssel funktioniert, sieht aber keine Seite. Teile in Notion eine Seite mit deiner Integration (••• → Verbindungen) und versuche es erneut.'; }
    else {
      cfg.token = token;
      $('pages').innerHTML = pages.map(p => `<button type="button" class="pagebtn" data-page="${p.id}">${esc(p.title)}</button>`).join('');
      $('setupMsg').textContent = ''; showSetup('stPick');
    }
  } catch (err) { $('setupMsg').textContent = err.status === 401 ? 'Der Schlüssel ist ungültig.' : 'Fehler: ' + err.message; }
  $('connBtn').disabled = false;
}
async function createIn(pageId) {
  $('pickMsg').textContent = 'Suche in der Seite …';
  try {
    const c = makeClient(cfg.token);
    const inPage = await c.findInPage(pageId);
    if (inPage.habitDb && inPage.logDb) { await finishSetup(cfg.token, inPage); return; }
    $('pickMsg').textContent = 'Lege Datenbanken an …';
    await finishSetup(cfg.token, await c.createDatabases(pageId));
  }
  catch (err) { $('pickMsg').textContent = 'Fehler: ' + err.message; }
}
async function finishSetup(token, ids) {
  cfg = { token, habitDb: ids.habitDb, logDb: ids.logDb }; await save('cfg', cfg);
  notion = makeClient(token); $('setup').hidden = true; $('main').hidden = false; $('addBtn').hidden = false; $('tokenIn').value = '';
  render(); await sync();
}

// ---------- wire up ----------
function bind() {
  $('days').addEventListener('click', e => { const b = e.target.closest('.day'); if (b) { sel = b.dataset.d; render(); } });
  $('list').addEventListener('click', e => {
    const c = e.target.closest('.chk'); if (c) { const h = habits.find(x => x.id === c.dataset.id); setDone(c.dataset.id, sel, !isDone(h, sel)); return; }
    const ed = e.target.closest('[data-edit]'); if (ed) openEditor(habits.find(x => x.id === ed.dataset.edit));
  });
  $('addBtn').addEventListener('click', () => { if (notion) openEditor(null); });
  $('syncBtn').addEventListener('click', () => sync());
  $('fMode').addEventListener('change', modeUI);
  $('fDays').addEventListener('click', e => { const b = e.target.closest('.chip'); if (b) b.classList.toggle('on'); });
  $('fEmojis').addEventListener('click', e => { const b = e.target.closest('[data-emoji]'); if (!b) return; $('fIcon').value = b.dataset.emoji; for (const x of $('fEmojis').children) x.classList.toggle('on', x === b); });
  $('fHint').addEventListener('click', e => { const b = e.target.closest('.chip'); if (!b) return; for (const x of $('fHint').children) x.classList.toggle('on', x === b); $('hintNote').textContent = HINT_NOTES[b.dataset.hint]; });
  $('edForm').addEventListener('submit', saveEditor);
  $('cancelBtn').addEventListener('click', () => $('editor').close());
  $('delBtn').addEventListener('click', archiveHabit);
  $('tabs').addEventListener('click', e => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
  const det = e => { const b = e.target.closest('[data-detail]'); if (b) openDetail(habits.find(x => x.id === b.dataset.detail)); };
  $('allList').addEventListener('click', det); $('pausedList').addEventListener('click', det);
  $('dClose').addEventListener('click', () => $('detail').close());
  $('dEdit').addEventListener('click', () => { const h = habits.find(x => x.id === $('dEdit').dataset.id); $('detail').close(); if (h) openEditor(h); });
  $('histBtn').addEventListener('click', () => loadHistory(true));
  $('tokenForm').addEventListener('submit', connect);
  $('pages').addEventListener('click', e => { const b = e.target.closest('.pagebtn'); if (b) createIn(b.dataset.page); });
  $('backBtn').addEventListener('click', () => showSetup('stToken'));
  $('settingsBtn').addEventListener('click', () => { $('setInfo').textContent = lastSync ? 'Zuletzt abgeglichen: ' + new Date(lastSync).toLocaleString('de-DE') : 'Noch nicht abgeglichen'; $('settings').showModal(); });
  $('closeSet').addEventListener('click', () => $('settings').close());
  $('logoutBtn').addEventListener('click', async () => {
    if ($('logoutBtn').dataset.confirm !== '1') { $('logoutBtn').dataset.confirm = '1'; $('logoutBtn').textContent = 'Wirklich trennen?'; return; }
    cfg = { token: '', habitDb: '', logDb: '' }; habits = []; log = {}; queue = {};
    await save('cfg', cfg); await persist(); if (native) { const p = await LocalNotifications.getPending(); if (p.notifications.length) await LocalNotifications.cancel({ notifications: p.notifications.map(n => ({ id: n.id })) }); }
    $('settings').close(); $('logoutBtn').dataset.confirm = ''; $('logoutBtn').textContent = 'Notion trennen'; showSetup('stToken');
  });
  $('permBtn').addEventListener('click', () => reschedule());
  if (native) {
    App.addListener('appStateChange', ({ isActive }) => { if (isActive && notion) { if (sel < addDays(todayIso(), -6)) sel = todayIso(); sync(true); } });
    App.addListener('backButton', () => { for (const d of ['editor', 'settings', 'detail']) if ($(d).open) { $(d).close(); return; } App.exitApp(); });
  }
}

(async function start() {
  bind();
  cfg = await load('cfg', cfg);
  habits = await load('habits', []); log = await load('log', {}); queue = await load('queue', {}); slots = await load('slots', {});
  { const hs = await load('history', {}); history = hs.history || {}; histAt = hs.histAt || 0; }
  if (cfg.token) notion = makeClient(cfg.token);
  await setupNotifications();
  if (!cfg.token) { showSetup('stToken'); return; } $('main').hidden = false; render(); sync(true);
})();
