import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { LocalNotifications } from '@capacitor/local-notifications';
import { App } from '@capacitor/app';
import { registerPlugin } from '@capacitor/core';
import { makeClient, WEEKDAYS, HINTS, KINDS, asEntry, DEFAULT_STORES } from './notion.js';
const ShareIn = registerPlugin('ShareIn');
import { makeLocalStore } from './local.js';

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
let cfg = { token: '', habitDb: '', logDb: '', mode: '' };
let shop = { items: [], stores: [] }, shopStore = '__all', shopHidden = new Set(), shopSyncing = false, capKind = 'idea', inboxIds = null;
let migrateLocal = false, longPressed = false, entryHid = '', entryDate = '';
let habits = [], log = {}, queue = {}, slots = {}, history = {}, histAt = 0, view = 'today', items = [];
let taskSpec = null, taskChecked = false, keepDone = {};
let shopPropsOk = false, itemEdit = null;
let routines = [], routineSpec = null, routineChecked = false, routineOpen = null;
let sel = todayIso(), notion = null, syncing = false, lastSync = 0, schemaOk = false;
const CHANNELS = { Laut: { id: 'h_laut', name: 'Laut (Ton + Pop-up)', importance: 5 }, Normal: { id: 'h_normal', name: 'Normal (Ton)', importance: 3 }, Leise: { id: 'h_still', name: 'Leise (ohne Ton, auch auf dem Sperrbildschirm)', importance: 3, sound: 'silence.wav' } };

function toast(t, err) {
  const el = $('toast'); el.textContent = t; el.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.className = 'toast'; }, 3500);
}

// ---------- domain ----------
const isDone = (h, d) => !!(log[h.id + '|' + d] && log[h.id + '|' + d].done);
const entryOf = (h, d) => log[h.id + '|' + d] || null;
const kindOf = h => h.kind || 'bool';
function doneFrom(h, e) {
  if (kindOf(h) === 'num') return (Number(e.value) || 0) >= (Number(h.goal) || 1);
  if (kindOf(h) === 'list') return (h.steps || []).length > 0 && (e.steps || []).length >= h.steps.length;
  return !!e.done;
}
function progressText(h, e) {
  if (!e) return '';
  if (kindOf(h) === 'num') return (e.value === undefined || e.value === null ? 0 : fmtNum(e.value)) + (h.goal ? '/' + fmtNum(h.goal) : '');
  if (kindOf(h) === 'list') return (e.steps || []).length + '/' + (h.steps || []).length;
  return '';
}
const fmtNum = n => String(Math.round(Number(n) * 10) / 10).replace('.', ',');
const isPartial = (h, d) => { const e = entryOf(h, d); return !!e && !e.done && ((Number(e.value) || 0) > 0 || (e.steps || []).length > 0); };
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
const isAnlass = h => h.art === 'Anlass';
const anlaesse = () => habits.filter(h => h.active && isAnlass(h)).sort((a, b) => (a.time || '99').localeCompare(b.time || '99') || a.name.localeCompare(b.name));
// open items for an occasion on a given date (permanent items reset every time)
const openItems = (aid, d) => items.filter(i => i.aid === aid && (i.keep ? i.doneAt !== d : !i.done));
const shownItems = (aid, d) => items.filter(i => i.aid === aid && (!i.done || i.doneAt === d || (i.keep)));
const sortedAll = () => habits.filter(h => h.active).sort((a, b) => (a.time || '99').localeCompare(b.time || '99') || a.order - b.order);
const sorted = () => sortedAll().filter(h => !isAnlass(h));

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
  $('occAll').innerHTML = anlaesse().map(a => { const n = openItems(a.id, todayIso()).length;
    return `<button class="occ${n ? '' : ' clear'}" data-list="${a.id}"><span class="oi">${esc(a.icon || '📌')}</span><span><b>${esc(a.name)}</b><small>${a.days.length ? esc((a.days.length === 7 ? 'täglich' : a.days.join(' · ')) + (a.time ? ' · ' + a.time : '')) : 'ohne festen Tag'} · ${n ? n + ' offen' : 'nichts offen'}</small></span><span class="arr">›</span></button>`; }).join('');
  $('occAllBox').hidden = !anlaesse().length;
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
  if (kindOf(h) === 'num') {
    const vals = Object.keys(log).filter(k => k.startsWith(h.id + '|') && k.split('|')[1] >= addDays(today, -29)).map(k => Number(log[k].value) || 0).filter(v => v > 0);
    if (vals.length) { const sum = vals.reduce((a, b) => a + b, 0); tiles.push([fmtNum(sum / vals.length) + ' ' + (h.unit || ''), 'Ø pro Eintrag (30 Tage)']); tiles.push([fmtNum(sum) + ' ' + (h.unit || ''), 'Summe 30 Tage']); }
  }
  const notes = Object.keys(log).filter(k => k.startsWith(h.id + '|') && log[k].note).sort().reverse().slice(0, 3);
  $('dNotes').innerHTML = notes.map(k => `<p class="sub"><b>${fmtDate(k.split('|')[1])}:</b> ${esc(log[k].note)}</p>`).join('');
  $('dNotesBox').hidden = !notes.length;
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
  $('todayView').hidden = v !== 'today'; $('allView').hidden = v !== 'all'; $('shopView').hidden = v !== 'shop';
  for (const b of $('tabs').children) b.classList.toggle('on', b.dataset.view === v);
  if (v === 'all') loadHistory(); else if (v === 'shop') { render(); syncShop(); } else render();
}

// ---------- shopping list (shared via its own Notion key if set) ----------
const STORE_ICONS = { Supermarkt: '🛒', 'Gemüseladen': '🥬', Baumarkt: '🔧', Freitagsmarkt: '🧺', 'Aus dem Ausland': '✈️', Apotheke: '💊' };
const storeIcon = n => STORE_ICONS[n] || '🏪';
const shopClient = () => cfg.shopToken ? makeClient(cfg.shopToken) : notion;
function storesList() {
  const set = [...(shop.stores.length ? shop.stores : DEFAULT_STORES)];
  for (const i of shop.items) if (i.store && !set.includes(i.store)) set.push(i.store);
  for (const x of (cfg.extraStores || [])) if (!set.includes(x)) set.push(x);
  return set;
}
async function syncShop(quiet) {
  const c = shopClient(); if (!c || shopSyncing) return; shopSyncing = true;
  try {
    if (!cfg.shopDb) { cfg.shopDb = await c.ensureShopDb(cfg.habitDb, !cfg.shopToken); await save('cfg', cfg); }
    if (!cfg.shopDb) { $('shopMsg').textContent = 'Keine Einkaufsliste gefunden. Prüfe den Schlüssel in den Einstellungen.'; return; }
    if (!shopPropsOk && c.ensureProps) { try { await c.ensureProps(cfg.shopDb, { Notiz: { rich_text: {} }, Foto: { files: {} }, Fotos: { number: {} } }); } catch (e) { if (e.code === 'offline') throw e; } shopPropsOk = true; }
    shop = await c.shop(cfg.shopDb); await save('shop', shop); $('shopMsg').textContent = '';
    if (view === 'shop') render();
  } catch (e) { if (!quiet) toast('Einkaufsliste: ' + (e.code === 'offline' ? 'offline' : e.message), e.code !== 'offline'); }
  finally { shopSyncing = false; }
}
function renderShop() {
  $('title').textContent = 'Einkauf'; $('ring').hidden = true;
  const stores = storesList(); if (shopStore !== ALL && !stores.includes(shopStore)) shopStore = ALL;
  const openN = st => shop.items.filter(i => i.store === st && !i.bought).length;
  $('sub').textContent = shop.items.filter(i => !i.bought).length + ' auf der Liste' + (cfg.shopToken ? ' · gemeinsam' : '');
  const allOpen = shop.items.filter(i => !i.bought).length;
  $('stores').innerHTML = `<button class="store${shopStore === ALL ? ' on' : ''}" data-store="${ALL}">Alle${allOpen ? ` <b>${allOpen}</b>` : ''}</button>` + stores.map(st => `<button class="store${st === shopStore ? ' on' : ''}" data-store="${esc(st)}"><span>${storeIcon(st)}</span> ${esc(st)}${openN(st) ? ` <b>${openN(st)}</b>` : ''}</button>`).join('') + '<button class="store add" id="addStore" type="button">+ Laden</button>';
  const today = todayIso();
  const inStore = i => shopStore === ALL || i.store === shopStore;
  const open = shop.items.filter(i => inStore(i) && !i.bought).sort((a, b) => a.name.localeCompare(b.name));
  const done = shop.items.filter(i => inStore(i) && i.bought && i.boughtAt === today && !shopHidden.has(i.id));
  $('shopText').placeholder = shopStore === ALL ? 'Artikel hinzufügen … (Laden wählen)' : 'Artikel für ' + shopStore + ' …';
  const row = i => `<li class="it${i.bought ? ' ok' : ''}">`;
  if (shopStore === ALL) {
    const groups = stores.map(st => ({ st, list: open.concat(done).filter(i => i.store === st) })).filter(g => g.list.length);
    $('shopList').innerHTML = groups.map(g => `<li class="ghead">${storeIcon(g.st)} ${esc(g.st)}</li>` + g.list.map(i => row(i) + itemInner(i)).join('')).join('') || '<li class="empty">Nichts auf der Liste.</li>';
  } else
  $('shopList').innerHTML = open.concat(done).map(i => `<li class="it${i.bought ? ' ok' : ''}"><button class="chk sm" data-shop="${i.id}" aria-label="${esc(i.name)} ${i.bought ? 'zurück auf die Liste' : 'gekauft'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button><button type="button" class="nm" data-smove="${i.id}">${shopLabel(i)}</button>${photoCount(i) ? `<button type="button" class="ph" data-sphoto="${i.id}" aria-label="Fotos ansehen">📷${photoCount(i) > 1 ? '<small>' + photoCount(i) + '</small>' : ''}</button>` : ''}<button class="x" data-sdel="${i.id}" aria-label="löschen">×</button></li>`).join('') || '<li class="empty">Nichts auf der Liste.</li>';
  $('shopDone').hidden = !done.length;
  renderSugg();
  const freq = shop.items.filter(i => inStore(i) && i.bought && i.count > 0 && (i.boughtAt !== today || shopHidden.has(i.id))).sort((a, b) => b.count - a.count).slice(0, 16);
  $('freq').innerHTML = freq.map(i => `<button class="chip" data-again="${i.id}">+ ${esc(i.name)}</button>`).join('');
  $('freqBox').hidden = !freq.length;
}
const ALL = '__all';
function shopLabel(i) { return esc(i.name) + (i.note ? `<small class="nt">${esc(i.note)}</small>` : ''); }
function itemInner(i) { return `<button class="chk sm" data-shop="${i.id}" aria-label="${esc(i.name)} ${i.bought ? 'zurück auf die Liste' : 'gekauft'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button><button type="button" class="nm" data-smove="${i.id}">${shopLabel(i)}</button>${photoCount(i) ? `<button type="button" class="ph" data-sphoto="${i.id}" aria-label="Fotos ansehen">📷${photoCount(i) > 1 ? '<small>' + photoCount(i) + '</small>' : ''}</button>` : ''}<button class="x" data-sdel="${i.id}" aria-label="löschen">×</button></li>`; }
function renderSugg() {
  const q = $('shopText').value.trim().toLowerCase();
  if (q.length < 2) { $('shopSugg').innerHTML = ''; return; }
  const hits = shop.items.filter(i => i.name.toLowerCase().includes(q)).sort((a, b) => a.bought - b.bought || b.count - a.count).slice(0, 5);
  $('shopSugg').innerHTML = hits.map(i => i.bought
    ? `<button type="button" class="sugg" data-again="${i.id}">+ ${esc(i.name)} <small>${storeIcon(i.store)} ${esc(i.store)} · wieder auf die Liste</small></button>`
    : `<div class="sugg have">✓ ${esc(i.name)} <small>steht schon bei ${storeIcon(i.store)} ${esc(i.store)}</small></div>`).join('');
}
async function addShopItem(name, store, note) {
  name = name.trim(); if (!name) return ''; const c = shopClient(); if (!c || !cfg.shopDb) { toast('Einkaufsliste noch nicht bereit', true); return ''; }
  const ex = shop.items.find(i => i.store === store && i.name.toLowerCase() === name.toLowerCase());
  if (ex) { if (ex.bought) { ex.bought = false; shopHidden.delete(ex.id); render(); try { await c.setShop(ex.id, ex); } catch (e) { toast(e.message, true); } } else toast('Steht schon drauf'); return ex.id; }
  const tmp = { id: 'tmp' + Date.now(), name, store, bought: false, boughtAt: '', count: 0, note: note || '', photo: null };
  shop.items.push(tmp); render();
  try { tmp.id = await c.addShop(cfg.shopDb, name, store, note); await save('shop', shop); render(); return tmp.id; }
  catch (e) { shop.items = shop.items.filter(i => i !== tmp); render(); toast('Konnte nicht speichern: ' + e.message, true); return ''; }
}
let moveId = null;
function openMove(id) {
  const i = shop.items.find(x => x.id === id); if (!i) return; moveId = id;
  $('moveTitle').textContent = i.name + ' verschieben nach …';
  $('moveStores').innerHTML = storesList().map(st => `<button type="button" class="chip${st === i.store ? ' on' : ''}" data-to="${esc(st)}">${storeIcon(st)} ${esc(st)}</button>`).join('');
  $('moveDlg').showModal();
}
async function moveShop(st) {
  const i = shop.items.find(x => x.id === moveId); $('moveDlg').close(); if (!i || i.store === st) return;
  const old = i.store; i.store = st; render();
  try { await shopClient().setShop(i.id, i); await save('shop', shop); toast('Verschoben: ' + st); } catch (e) { i.store = old; render(); toast(e.message, true); }
}
async function toggleShop(id) {
  const i = shop.items.find(x => x.id === id); if (!i || id.startsWith('tmp')) return;
  const prev = { ...i };
  if (i.bought) { i.bought = false; i.boughtAt = ''; i.count = Math.max(0, i.count - 1); } else { i.bought = true; i.boughtAt = todayIso(); i.count = (i.count || 0) + 1; }
  render();
  try { await shopClient().setShop(i.id, i); await save('shop', shop); } catch (e) { Object.assign(i, prev); render(); toast(e.message, true); }
}
async function deleteShop(id) {
  const i = shop.items.find(x => x.id === id); if (!i) return;
  shop.items = shop.items.filter(x => x !== i); render();
  try { await shopClient().removeShop(id); await save('shop', shop); } catch (e) { shop.items.push(i); render(); toast(e.message, true); }
}

// ---------- quick capture: idea / task / shopping / occasion ----------
function capUI() {
  for (const b of $('cKinds').children) b.classList.toggle('on', b.dataset.cap === capKind);
  $('cAnlass').hidden = capKind !== 'anlass'; $('cKeepBox').hidden = capKind !== 'anlass'; $('cShop').hidden = capKind !== 'shop'; $('cDueBox').hidden = capKind !== 'task';
  $('cText').placeholder = { idea: 'Gedanke, Link …', task: 'Was ist zu tun?', anlass: 'z. B. Geld zurückgeben', shop: 'z. B. Tomaten' }[capKind];
  $('cSave').textContent = { idea: 'Idee speichern', task: 'Aufgabe speichern', anlass: 'Merken', shop: 'Auf die Liste' }[capKind];
  $('cHint').hidden = !(capKind === 'shop' || capKind === 'anlass'); capPhotoUI();
}
async function saveCapture(e) {
  e.preventDefault();
  const text = $('cText').value.trim(); if (!text) return;
  const photos = capPhotos; capPhotos = []; capPhotoUI();
  const [first, ...rest] = text.split('\n'), note = rest.join('\n').trim();
  if (capKind === 'anlass') { const b = $('cWhich').querySelector('.on'); if (!b) { toast('Erst einen Anlass anlegen', true); return; } listAid = b.dataset.aid; $('capture').close();
    const id = await addItem(b.dataset.aid, first.trim(), $('cKeep').checked, note); if (id && photos.length) await addPhotos('anlass', id, photos); return; }
  if (capKind === 'shop') { const b = $('cStores').querySelector('.on'); $('capture').close(); const st = b ? b.dataset.store : storesList()[0];
    const id = await addShopItem(first.trim(), st, note); toast('Auf der Liste: ' + st); if (id && photos.length) await addPhotos('shop', id, photos); return; }
  $('capture').close();
  try {
    if (!inboxIds || inboxIds.fallback) { inboxIds = await notion.findInbox(cfg.habitDb); }
    const pg = await notion.capture(capKind === 'task' ? inboxIds.tasks : inboxIds.ideas, capKind, text, capKind === 'task' ? $('cDue').value : '');
    if (photos.length && pg && pg.id && !notion.local) {
      try { for (const bl of photos) await notion.addPhotoBlock(pg.id, await notion.uploadPhoto(bl, 'foto-' + todayIso() + '.jpg')); }
      catch (err) { toast('Gespeichert, aber Foto nicht: ' + err.message, true); return; }
    }
    toast(capKind === 'task' ? 'Aufgabe gespeichert' : 'Idee gespeichert');
  } catch (err) {
    toast((err.status === 404 || err.code === 'object_not_found') ? 'Kein Zugriff auf die Ziel-Datenbank – in Notion für die Verbindung freigeben' : 'Nicht gespeichert: ' + err.message, true);
    $('cText').value = text; $('capture').showModal();
  }
}

// ---------- render ----------
function render() {
  if (view === 'all') { renderAll(); return; }
  if (view === 'shop') { renderShop(); return; }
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

  const todays = sorted().filter(h => dueOn(h, sel)), rDue = routinesOn(sel);
  const done = todays.filter(h => isDone(h, sel)).length + rDue.filter(r => r.lastDate === sel).length, total = todays.length + rDue.length;
  const p = total ? Math.round(done / total * 100) : 0;
  $('arc').setAttribute('stroke-dasharray', p + ' 100');
  $('pct').textContent = total ? done + '/' + total : '–';
  const pending = Object.keys(queue).length;
  $('sub').textContent = (total ? (done === total ? 'Alles erledigt' : (total - done) + ' offen') : 'Nichts fällig')
    + (pending ? ' · ' + pending + ' noch nicht gespeichert' : '');
  const occ = anlaesse().filter(a => a.days.includes(wd(sel)));
  $('occ').innerHTML = occ.map(a => { const n = openItems(a.id, sel).length;
    return `<button class="occ${n ? '' : ' clear'}" data-list="${a.id}"><span class="oi">${esc(a.icon || '📌')}</span><span><b>${esc(a.name)}</b><small>${esc(a.time || '')}${n ? ' · ' + n + ' nicht vergessen' : ' · nichts offen'}</small></span><span class="arr">›</span></button>`; }).join('');
  $('list').innerHTML = todays.map(h => {
    const ok = isDone(h, sel), e = entryOf(h, sel), part = isPartial(h, sel), pt = progressText(h, e);
    const kindTxt = kindOf(h) === 'num' ? ' · ' + (h.goal ? 'Ziel ' + fmtNum(h.goal) + ' ' : '') + esc(h.unit || '') : kindOf(h) === 'list' ? ' · ' + (h.steps || []).length + ' Schritte' : '';
    const extra = h.interval ? 'alle ' + h.interval + ' Tage' : (h.days.length === 7 ? 'täglich' : h.days.join(' · '));
    return `<li class="${ok ? 'ok' : ''}"><button class="t" data-edit="${h.id}">${esc(h.time || '–')}</button>
      <button class="info" data-edit="${h.id}"><span class="n">${esc(h.icon)} ${esc(h.name)}</span><span class="m"><span class="k ${h.art === 'Aufgabe' ? 'a' : 'h'}">${esc(h.art)}</span> · ${esc(extra)}${kindTxt}${h.hint && h.hint !== 'Laut' ? ' · ' + (h.hint === 'Aus' ? '🔕' : h.hint === 'Leise' ? '🔈' : '🔉') : ''}${e && e.note ? ' · 📝' : ''}</span></button>
      <button class="chk${part ? ' part' : ''}" data-id="${h.id}" aria-label="${esc(h.name)} ${ok ? 'erledigt, ändern' : 'eintragen'}">${part || (pt && !ok) ? `<b class="pv">${esc(pt)}</b>` : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`}</button></li>`;
  }).join('') + rDue.map(r => { const ok = r.lastDate === sel, nx = routineNext(r);
    return `<li class="${ok ? 'ok' : ''}"><button class="t" data-routine="${r.id}">${ROUTINE_TIME}</button>
      <button class="info" data-routine="${r.id}"><span class="n">🔁 ${esc(r.name)}</span><span class="m"><span class="k a">Routine</span> · ${ok ? 'erledigt' : !nx ? 'noch nie gemacht' : nx < sel ? 'überfällig seit ' + fmtDate(nx) : nx === sel ? 'heute fällig' : 'fällig ' + fmtDate(nx)}${ok ? '' : kmText(r)}</span></button>
      <button class="chk" data-routine="${r.id}" aria-label="${esc(r.name)} eintragen"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button></li>`; }).join('')
    || '<li class="empty">Für diesen Tag ist nichts geplant.</li>';

  const week = []; for (let i = 6; i >= 0; i--) week.push(addDays(today, -i));
  const rows = sorted().filter(h => !h.interval);
  $('grid').innerHTML = rows.length ? rows.map(h => `<div class="row"><div class="nm">${esc(h.name)}</div>${week.map(d => `<div class="dot ${!dueOn(h, d) ? 'x' : isDone(h, d) ? 'y' : isPartial(h, d) ? 'p' : ''}"></div>`).join('')}<div class="st">${streak(h)}</div></div>`).join('') : '<div class="empty">Noch keine Gewohnheiten.</div>';
  const intv = sorted().filter(h => h.interval);
  const rts = routines.map(r => ({ r, next: routineNext(r) })).sort((a, b) => (a.next || '0').localeCompare(b.next || '0'));
  $('later').innerHTML = rts.map(({ r, next }) => {
    const late = !next || next <= today || kmDue(r);
    const when = !next ? 'noch nie gemacht' : next < today ? 'überfällig seit ' + fmtDate(next) : next === today ? 'heute fällig' : 'fällig ' + fmtDate(next);
    const kmTxt = r.everyKm ? (r.lastKm != null ? kmText(r) : ' · alle ' + fmtKm(r.everyKm) + ' km') : '';
    return `<button class="row2 rt${late ? ' late' : ''}" data-routine="${r.id}"><span>${esc(r.name)}</span><span>${when}${kmTxt}</span></button>`;
  }).join('') + intv.map(h => `<div class="row2"><span>${esc(h.icon)} ${esc(h.name)}</span><span>${h.next ? 'fällig ' + fmtDate(h.next) : 'kein Datum'}</span></div>`).join('');
  $('laterBox').hidden = !intv.length && !rts.length;
}

// ---------- sync ----------
async function persist() { await save('items', items); await save('habits', habits); await save('log', log); await save('queue', queue); await save('slots', slots); }

async function flush() {
  for (const key of Object.keys(queue)) {
    const want = asEntry(queue[key]), [hid, date] = key.split('|');
    const h = habits.find(x => x.id === hid); if (!h) { delete queue[key]; continue; }
    const e = log[key];
    if (e && e.id) await notion.setLog(e.id, want);
    else { const id = await notion.createLog(cfg.logDb, h, date, want); log[key] = { ...want, id }; }
    delete queue[key];
  }
}

async function sync(quiet) {
  if (!notion || syncing) return; syncing = true;
  try {
    if (!schemaOk) { await notion.ensureSchema(cfg.habitDb, cfg.logDb); schemaOk = true; }
    await flush();
    const [hs, lg] = await Promise.all([notion.habits(cfg.habitDb), notion.log(cfg.logDb, addDays(todayIso(), -120))]);
    habits = hs;
    try { await syncItems(); } catch (e) { if (e.code === 'offline') throw e; console.warn('Anlass-Liste', e); }
    try { await syncRoutines(); } catch (e) { if (e.code === 'offline') throw e; console.warn('Routinen', e); }
    for (const k of Object.keys(queue)) { lg[k] = { ...asEntry(queue[k]), id: (lg[k] && lg[k].id) || (log[k] && log[k].id) || '' }; }
    log = lg; lastSync = Date.now();
    await persist(); render(); await reschedule();
    if (!quiet && !notion.local) toast('Mit Notion abgeglichen');
  } catch (e) {
    if (e.status === 401) { toast('Notion-Schlüssel ungültig. Bitte in den Einstellungen neu eingeben.', true); }
    else if (!quiet || e.code !== 'offline') toast((e.code === 'offline' ? 'Offline – Änderungen werden später gespeichert' : 'Notion: ' + e.message), e.code !== 'offline');
    await persist(); render();
  } finally { syncing = false; }
}

async function setDone(hid, date, want) {
  const h = habits.find(x => x.id === hid); if (!h) return;
  const prev = log[hid + '|' + date] || {};
  return setEntry(hid, date, { ...prev, done: want });
}
async function setEntry(hid, date, entry) {
  const h = habits.find(x => x.id === hid); if (!h) return;
  const key = hid + '|' + date, was = !!(log[key] && log[key].done);
  const want = !!entry.done;
  const clean = { done: want, value: entry.value, note: entry.note || '', steps: entry.steps || [] };
  log[key] = { ...clean, id: log[key] ? log[key].id : '' };
  queue[key] = clean;
  if (h.interval && want && !was) { h.next = addDays(date, h.interval); if (notion) { try { await notion.setNext(h.id, h.next); } catch (e) { } } toast('Nächstes Mal: ' + fmtDate(h.next)); }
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
    for (const c of Object.values(CHANNELS)) await LocalNotifications.createChannel({ ...c, visibility: 1, vibration: c.importance >= 3 && !c.sound });
    for (const id of ['habits', 'h_leise']) { try { await LocalNotifications.deleteChannel({ id }); } catch (e) { } }
    await LocalNotifications.registerActionTypes({ types: [{ id: 'HABIT', actions: [{ id: 'done', title: 'Erledigt ✓' }, { id: 'snooze', title: 'In 15 Min.' }] }, { id: 'ANLASS', actions: [{ id: 'snooze', title: 'In 15 Min.' }] }] });
    await LocalNotifications.addListener('localNotificationActionPerformed', async ev => {
      const x = (ev.notification && ev.notification.extra) || {};
      if (x.routines) { sel = todayIso(); if (view !== 'today') setView('today'); render(); return; }
      if (!x.hid) return;
      if (ev.actionId === 'done') { await setDone(x.hid, x.date, true); toast('Abgehakt: ' + (ev.notification.title || '')); }
      else if (ev.actionId === 'snooze') {
        await LocalNotifications.schedule({ notifications: [{ ...ev.notification, id: notifId(x.hid, x.date) + 50, schedule: { at: new Date(Date.now() + 15 * 60e3), allowWhileIdle: true } }] });
        toast('Erinnere in 15 Minuten');
      } else { sel = x.date; if (view !== 'today') setView('today'); render(); if (x.aid) openList(x.aid); else if (x.entry) openEntry(x.hid, x.date); }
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
          channelId: (CHANNELS[h.hint] || CHANNELS.Laut).id, actionTypeId: kindOf(h) === 'bool' ? 'HABIT' : 'ANLASS', extra: { hid: h.id, date: d, entry: kindOf(h) !== 'bool' }, smallIcon: 'ic_stat_habit', schedule: { at, allowWhileIdle: true } });
      }
    }
    for (let i = 0; i < 14; i++) {   // routines: one quiet note on the day they fall due
      const d = addDays(todayIso(), i), due = routines.filter(r => routineNext(r) === d);
      if (!due.length) continue;
      const [hh, mm] = ROUTINE_TIME.split(':').map(Number), at = new Date(d + 'T12:00:00'); at.setHours(hh, mm, 0, 0);
      if (at.getTime() <= now) continue;
      list.push({ id: notifId('__routines', d), title: '🔁 ' + (due.length === 1 ? due[0].name : due.length + ' Routinen fällig'), body: due.length === 1 ? 'Heute fällig' : due.map(r => '• ' + r.name).join('\n'),
        channelId: CHANNELS.Leise.id, extra: { routines: true, date: d }, smallIcon: 'ic_stat_habit', schedule: { at, allowWhileIdle: true } });
    }
    for (let i = 0; i < 14; i++) {
      const d = addDays(todayIso(), i);
      for (const a of anlaesse()) {
        if (!a.time || !/^\d{1,2}:\d{2}$/.test(a.time) || !a.days.includes(wd(d)) || a.hint === 'Aus') continue;
        const open = openItems(a.id, d); if (!open.length) continue;
        const [hh, mm] = a.time.split(':').map(Number);
        const at = new Date(d + 'T12:00:00'); at.setHours(hh, mm, 0, 0);
        if (at.getTime() <= now) continue;
        list.push({ id: notifId(a.id, d), title: (a.icon ? a.icon + ' ' : '') + a.name + ' – nicht vergessen', body: open.map(x => '• ' + x.text).join('\n'),
          largeBody: open.map(x => '• ' + x.text).join('\n'), channelId: (CHANNELS[a.hint] || CHANNELS.Laut).id, actionTypeId: 'ANLASS',
          extra: { hid: a.id, aid: a.id, date: d }, smallIcon: 'ic_stat_habit', schedule: { at, allowWhileIdle: true } });
      }
    }
    for (let i = 0; i < list.length; i += 50) await LocalNotifications.schedule({ notifications: list.slice(i, i + 50) });
    await persist();
  } catch (e) { console.warn('reschedule', e); }
}

// ---------- entry sheet (number, checklist, note) ----------
function openEntry(hid, date) {
  const h = habits.find(x => x.id === hid); if (!h) return;
  entryHid = hid; entryDate = date;
  const e = entryOf(h, date) || {};
  $('eTitle').textContent = (h.icon ? h.icon + ' ' : '') + h.name;
  const dd = new Date(date + 'T12:00:00');
  $('eSub').textContent = (date === todayIso() ? 'Heute' : wd(date) + ', ' + dd.getDate() + '.' + (dd.getMonth() + 1) + '.') + (kindOf(h) === 'num' && h.goal ? ' · Ziel ' + fmtNum(h.goal) + ' ' + (h.unit || '') : '');
  $('eNum').hidden = kindOf(h) !== 'num'; $('eList').hidden = kindOf(h) !== 'list'; $('eBool').hidden = kindOf(h) !== 'bool';
  $('eVal').value = e.value === undefined || e.value === null ? '' : e.value; $('eUnit').textContent = h.unit || '';
  $('eSteps').innerHTML = (h.steps || []).map((st, i) => `<label class="step"><input type="checkbox" data-step="${i}"${(e.steps || []).includes(i) ? ' checked' : ''}> <span>${esc(st)}</span></label>`).join('') || '<p class="sub">Noch keine Schritte – beim Bearbeiten eintragen.</p>';
  $('eDone').checked = !!e.done; $('eNote').value = e.note || '';
  $('entryDlg').showModal();
}
function stepVal(d) { const v = Number(String($('eVal').value).replace(',', '.')) || 0; $('eVal').value = Math.max(0, Math.round((v + d) * 10) / 10); }
async function saveEntry(ev) {
  ev.preventDefault();
  const h = habits.find(x => x.id === entryHid); if (!h) return;
  const raw = String($('eVal').value).replace(',', '.').trim();
  const entry = { value: kindOf(h) === 'num' && raw !== '' ? Number(raw) : undefined, note: $('eNote').value.trim(),
    steps: kindOf(h) === 'list' ? [...$('eSteps').querySelectorAll('input:checked')].map(x => Number(x.dataset.step)) : [] };
  entry.done = kindOf(h) === 'bool' ? $('eDone').checked : doneFrom(h, entry);
  $('entryDlg').close();
  await setEntry(h.id, entryDate, entry);
}

// ---------- occasion list ----------
let listAid = '';
function openList(aid) {
  const a = habits.find(h => h.id === aid); if (!a) return;
  listAid = aid; $('lTitle').textContent = (a.icon ? a.icon + ' ' : '') + a.name;
  $('lSub').textContent = a.days.length ? (a.days.length === 7 ? 'täglich' : a.days.join(' · ')) + (a.time ? ' · Erinnerung ' + a.time : '') : 'ohne festen Tag';
  renderList(); if (!$('listDlg').open) $('listDlg').showModal();
}
function renderList() {
  const d = todayIso();
  const its = items.filter(i => i.aid === listAid && (i.keep || !i.done || i.doneAt === d));
  const isOk = i => i.keep ? i.doneAt === d : i.done;
  its.sort((x, y) => isOk(x) - isOk(y) || x.keep - y.keep);
  $('lItems').innerHTML = its.length ? its.map(i => `<li class="it${isOk(i) ? ' ok' : ''}"><button class="chk sm" data-item="${i.id}" aria-label="abhaken"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button><button type="button" class="nm" data-iedit="${i.id}">${esc(i.text)}${i.keep ? ' <small>🔁 jedes Mal</small>' : ''}${i.note ? `<small class="nt">${esc(i.note)}</small>` : ''}</button>${photoCount(i) ? `<button type="button" class="ph" data-iphoto="${i.id}" aria-label="Fotos ansehen">📷${photoCount(i) > 1 ? '<small>' + photoCount(i) + '</small>' : ''}</button>` : ''}<button class="x" data-del="${i.id}" aria-label="entfernen">×</button></li>`).join('') : '<li class="empty">Nichts offen. Unten etwas eintragen.</li>';
}
// Occasion items live in "Alle Aufgaben" (property Anlass) when that database is reachable,
// otherwise in the app's own Anlass-Liste.
const anlassName = aid => (habits.find(h => h.id === aid) || {}).name || '';
const anlassId = n => (habits.find(h => h.art === 'Anlass' && h.name.trim().toLowerCase() === String(n).trim().toLowerCase()) || {}).id || '';
async function syncItems() {
  if (!notion.local && !taskChecked) { taskSpec = await notion.taskSetup().catch(e => { if (e.code === 'offline') throw e; return null; }); taskChecked = true; }
  if (!taskSpec) {
    if (!cfg.listDb) { cfg.listDb = await notion.ensureListDb(cfg.habitDb); await save('cfg', cfg); }
    items = await notion.listItems(cfg.listDb); return;
  }
  if (cfg.listDb && cfg.listDb !== 'local' && !cfg.listMoved) {   // one-time move of the old list
    for (const i of await notion.listItems(cfg.listDb)) {
      const n = anlassName(i.aid);
      if (n && !i.done) await notion.createTaskItem(taskSpec, n, i.text, i.keep);
      await notion.removeItem(i.id);
    }
    cfg.listMoved = true; await save('cfg', cfg);
  }
  const d = todayIso();
  items = (await notion.taskItems(taskSpec)).map(i => ({ ...i, aid: anlassId(i.anlass), doneAt: i.keep ? (keepDone[i.id] === d ? d : '') : i.doneAt })).filter(i => i.aid);
}
// ---------- routines from "Alle Aufgaben" ----------
const fmtKm = n => Math.round(n).toLocaleString('de-DE');
const routineNext = r => r.lastDate && r.every ? addDays(r.lastDate, r.every) : '';
const ROUTINE_TIME = '09:00', KM_WARN = 500;
const cars = () => [...new Set(routines.filter(r => r.everyKm && r.device).map(r => r.device))];
const isCarCheck = r => !r.everyKm && /auto/i.test(r.name) && cars().length > 0;
const kmLeft = r => r.everyKm && r.lastKm != null && r.curKm != null ? r.lastKm + r.everyKm - r.curKm : null;
const kmDue = r => { const k = kmLeft(r); return k != null && k <= KM_WARN; };
const kmText = r => { const k = kmLeft(r); if (!r.everyKm || r.lastKm == null) return '';
  return k == null || r.curKm <= r.lastKm ? ' · oder bei ' + fmtKm(r.lastKm + r.everyKm) + ' km'
    : k < 0 ? ' · km-Grenze ' + fmtKm(-k) + ' km überschritten' : ' · noch ca. ' + fmtKm(k) + ' km'; };
// due routines: today shows everything due or overdue (and what was done today), future days only what falls due that day
function routinesOn(d) {
  const t = todayIso();
  return routines.filter(r => { const nx = routineNext(r);
    if (d === t) return r.lastDate === t || !nx || nx <= t || kmDue(r);
    return d > t && nx === d; });
}
async function syncRoutines() {
  if (notion.local) return;
  if (!routineChecked) { routineSpec = await notion.routineSetup().catch(e => { if (e.code === 'offline') throw e; return null; }); routineChecked = true; }
  if (!routineSpec) return;
  routines = await notion.routines(routineSpec); await save('routines', routines);
}
function openRoutine(id) {
  const r = routines.find(x => x.id === id); if (!r) return; routineOpen = r;
  $('rTitle').textContent = r.name;
  const parts = [r.every ? 'alle ' + r.every + ' Tage' : '', r.everyKm ? 'alle ' + fmtKm(r.everyKm) + ' km' : ''].filter(Boolean).join(' oder ');
  const lastTxt = r.lastDate ? 'Zuletzt: ' + fmtDate(r.lastDate) + (r.lastKm != null ? ' bei ' + fmtKm(r.lastKm) + ' km' : '') : 'Noch nie eingetragen';
  const next = routineNext(r);
  $('rInfo').textContent = parts + ' · ' + lastTxt + (next ? ' · Nächstes Mal: ' + fmtDate(next) : '') + (r.everyKm && r.lastKm != null ? ' oder bei ' + fmtKm(r.lastKm + r.everyKm) + ' km' : '');
  $('rDate').value = todayIso();
  const fields = r.everyKm ? [{ dev: '', label: 'km-Stand jetzt' }] : isCarCheck(r) ? cars().map(c => ({ dev: c, label: 'km-Stand ' + c + ' (freiwillig)' })) : [];
  $('rKmBox').innerHTML = fields.map(f => `<label>${esc(f.label)}<input class="rkm" data-dev="${esc(f.dev)}" inputmode="numeric" placeholder="z. B. 121000" autocomplete="off"></label>`).join('');
  $('rKmBox').hidden = !fields.length;
  $('routineDlg').showModal();
}
async function saveRoutine(e) {
  e.preventDefault(); const r = routineOpen; if (!r) return;
  const date = $('rDate').value || todayIso();
  const vals = [...$('rKmBox').querySelectorAll('.rkm')].map(i => ({ dev: i.dataset.dev, km: Number(String(i.value).replace(/[.\s]/g, '').replace(',', '.')) || 0 }));
  const km = r.everyKm ? (vals[0] || {}).km || 0 : 0;
  if (r.everyKm && !km) { toast('Bitte den km-Stand eintragen', true); return; }
  $('rSave').disabled = true;
  try {
    const carVals = vals.filter(v => v.dev && v.km);
    if (carVals.length) for (const v of carVals) await notion.logRoutine(routineSpec, r, date, v.km, v.dev);
    else await notion.logRoutine(routineSpec, r, date, km);
    if (date > (r.lastDate || '')) r.lastDate = date; if (km && (r.lastKm == null || km > r.lastKm)) r.lastKm = km;
    const seen = [...carVals, ...(km && r.device ? [{ dev: r.device, km }] : [])];
    for (const v of seen) for (const x of routines) if (x.device === v.dev && (x.curKm == null || v.km > x.curKm)) x.curKm = v.km;
    await save('routines', routines); $('routineDlg').close(); render();
    const oil = routines.filter(x => x.everyKm && carVals.some(v => v.dev === x.device)).map(x => x.device + ': ' + (kmLeft(x) < 0 ? 'Ölwechsel überfällig' : 'noch ca. ' + fmtKm(kmLeft(x)) + ' km')).join(' · ');
    toast(oil || 'Eingetragen · nächstes Mal ' + fmtDate(routineNext(r)) + (r.everyKm ? ' oder bei ' + fmtKm(r.lastKm + r.everyKm) + ' km' : ''));
  } catch (err) { toast('Konnte nicht speichern: ' + err.message, true); }
  $('rSave').disabled = false;
}
async function addItem(aid, text, keep, note) {
  if (!text.trim() || !notion) return '';
  const tmp = { id: 'tmp' + Date.now(), aid, text: text.trim(), done: false, doneAt: '', keep, note: taskSpec ? note || '' : '', photo: null };
  items.push(tmp); renderList(); render();
  try { tmp.id = taskSpec ? await notion.createTaskItem(taskSpec, anlassName(aid), tmp.text, keep, note) : await notion.createItem(cfg.listDb, aid, tmp.text + (note ? ' – ' + note : ''), keep);
    await persist(); await reschedule(); renderList(); toast('Gemerkt'); return tmp.id; }
  catch (e) { items = items.filter(i => i !== tmp); renderList(); render(); toast('Konnte nicht speichern: ' + e.message, true); return ''; }
}

// ---------- notes & photos on shopping / occasion items ----------
const canPhoto = kind => kind === 'shop' ? !!(shopClient() && shopClient().uploadPhoto) : !!(taskSpec && taskSpec.count && !notion.local);
const photoCount = i => (i.nPhotos || 0) + (i.photo ? 1 : 0);
const photoClient = kind => kind === 'shop' ? shopClient() : notion;
const findItem = (kind, id) => kind === 'shop' ? shop.items.find(x => x.id === id) : items.find(x => x.id === id);
async function shrinkPhoto(file) {
  const bmp = await createImageBitmap(file), k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, 'image/jpeg', 0.8));
}
let photoResolve = null;
function pickPhotos(camera) {   // resolves to a list of shrunk JPEG blobs (gallery allows several)
  return new Promise(res => { photoResolve = res; const inp = $(camera ? 'fileCam' : 'fileGal'); inp.value = ''; inp.click(); });
}
async function onPhotoFile(e) {
  const fs = [...(e.target.files || [])].slice(0, 10), r = photoResolve; photoResolve = null; if (!r) return;
  const out = []; for (const f of fs) { try { out.push(await shrinkPhoto(f)); } catch (err) { toast('Ein Foto konnte nicht gelesen werden', true); } }
  r(out);
}
// photos live as image blocks inside the Notion page; "Fotos" counts them for the list. An older single photo may sit in "Foto".
async function addPhotos(kind, id, blobs) {
  if (!blobs.length || !canPhoto(kind) || !id || id.startsWith('tmp')) return;
  const c = photoClient(kind), it = findItem(kind, id); let n = 0;
  toast(blobs.length === 1 ? 'Foto wird hochgeladen …' : blobs.length + ' Fotos werden hochgeladen …');
  try {
    for (const bl of blobs) { const uid = await c.uploadPhoto(bl, 'foto-' + todayIso() + '.jpg'); await c.addPhotoBlock(id, uid); n++; }
  } catch (err) { toast((n ? n + ' gespeichert, Rest nicht: ' : 'Foto nicht gespeichert: ') + err.message, true); }
  if (!n) return;
  if (it) it.nPhotos = (it.nPhotos || 0) + n;
  try { await c.setCount(id, kind === 'shop' ? 'Fotos' : taskSpec.count, it ? it.nPhotos : n); } catch (e) { }
  if (kind === 'shop') await save('shop', shop); else await persist();
  render(); if ($('listDlg').open) renderList(); if (n === blobs.length) toast(n === 1 ? 'Foto gespeichert' : n + ' Fotos gespeichert');
}
async function loadPhotos(kind, it) {
  const list = await photoClient(kind).listPhotoBlocks(it.id);
  return (it.photo ? [{ legacy: true, url: it.photo.url }] : []).concat(list);
}
async function showPhotos(kind, id) {
  const it = findItem(kind, id); if (!it) return;
  $('pList').innerHTML = '<p class="sub">Fotos werden geladen …</p>'; $('photoDlg').showModal();
  try {
    const ps = await loadPhotos(kind, it);
    $('pList').innerHTML = ps.map(p => `<img src="${esc(p.url)}" alt="Foto">`).join('') || '<p class="sub">Keine Fotos gefunden.</p>';
  } catch (e) { $('pList').innerHTML = '<p class="sub">' + (e.code === 'offline' ? 'Offline – Fotos brauchen Internet.' : 'Fotos nicht ladbar: ' + esc(e.message)) + '</p>'; }
}
function openItemEdit(kind, id) {
  const it = findItem(kind, id);
  if (!it || id.startsWith('tmp')) return;
  if (kind === 'anlass' && !taskSpec) return;   // old Anlass-Liste: no notes/photos
  itemEdit = { kind, id, have: [], add: [], drop: new Set(), loading: false };
  $('iName').value = kind === 'shop' ? it.name : it.text; $('iNote').value = it.note || '';
  $('iStoreBox').hidden = kind !== 'shop';
  if (kind === 'shop') $('iStores').innerHTML = storesList().map(st => `<button type="button" class="chip${st === it.store ? ' on' : ''}" data-store="${esc(st)}">${storeIcon(st)} ${esc(st)}</button>`).join('');
  $('iPhotoBox').hidden = !canPhoto(kind); itemPhotoUI();
  $('itemDlg').showModal();
  if (canPhoto(kind) && photoCount(it)) {
    itemEdit.loading = true; itemPhotoUI(); const ed = itemEdit;
    loadPhotos(kind, it).then(ps => { ed.have = ps; }).catch(() => { }).finally(() => { ed.loading = false; if (itemEdit === ed) itemPhotoUI(); });
  }
}
function itemPhotoUI() {
  const ed = itemEdit; if (!ed) return;
  ed.addUrls = ed.addUrls || new Map();
  const have = ed.have.map((p, n) => ed.drop.has(n) ? '' : `<span class="pt"><img class="thumb" src="${esc(p.url)}" alt="Foto" data-big="${esc(p.url)}"><button type="button" class="px" data-drop="${n}" aria-label="Foto entfernen">×</button></span>`).join('');
  const add = ed.add.map((b, n) => { if (!ed.addUrls.has(b)) ed.addUrls.set(b, URL.createObjectURL(b)); const u = ed.addUrls.get(b);
    return `<span class="pt"><img class="thumb" src="${u}" alt="neues Foto" data-big="${u}"><button type="button" class="px" data-unadd="${n}" aria-label="Foto entfernen">×</button></span>`; }).join('');
  $('iThumbs').innerHTML = (ed.loading ? '<span class="sub">Fotos laden …</span>' : '') + have + add;
}
async function saveItemEdit(e) {
  e.preventDefault(); const ed = itemEdit; if (!ed) return;
  const name = $('iName').value.trim(), note = $('iNote').value.trim(); if (!name) { toast('Name fehlt', true); return; }
  $('itemDlg').close();
  const i = findItem(ed.kind, ed.id); if (!i) return;
  const c = photoClient(ed.kind), old = { ...i };
  if (ed.kind === 'shop') { const b = $('iStores').querySelector('.on'); Object.assign(i, { name, note, store: b ? b.dataset.store : i.store }); }
  else Object.assign(i, { text: name, note });
  render(); if ($('listDlg').open) renderList();
  try {
    if (ed.kind === 'shop') await c.editShop(i.id, i); else await c.editTaskItem(taskSpec, i.id, i);
    let removed = 0;
    for (const n of ed.drop) { const p = ed.have[n]; if (!p) continue;
      if (p.legacy) { await c.setPhoto(i.id, ed.kind === 'shop' ? 'Foto' : taskSpec.photo, null); i.photo = null; }
      else { await c.removeBlock(p.block); removed++; } }
    if (removed) { i.nPhotos = Math.max(0, (i.nPhotos || 0) - removed); await c.setCount(i.id, ed.kind === 'shop' ? 'Fotos' : taskSpec.count, i.nPhotos); }
    if (ed.kind === 'shop') await save('shop', shop); else await persist();
    render(); if ($('listDlg').open) renderList();
  } catch (err) { Object.assign(i, old); render(); toast('Nicht gespeichert: ' + err.message, true); return; }
  if (ed.add.length) await addPhotos(ed.kind, ed.id, ed.add);
}
let capPhotos = [];
function capPhotoUI() {
  $('cThumbs').innerHTML = capPhotos.map((b, n) => `<span class="pt"><img class="thumb" src="${URL.createObjectURL(b)}" alt="Foto"><button type="button" class="px" data-cdrop="${n}" aria-label="Foto entfernen">×</button></span>`).join('');
  $('cPhotoBox').hidden = notion.local && !(capKind === 'shop' && canPhoto('shop'));
}
async function toggleItem(id) {
  const i = items.find(x => x.id === id); if (!i || id.startsWith('tmp')) return;
  const d = todayIso(), prev = { ...i };
  if (i.keep) { i.doneAt = i.doneAt === d ? '' : d; } else { i.done = !i.done; i.doneAt = i.done ? d : ''; }
  renderList(); render();
  try {
    if (!taskSpec) await notion.setItem(i.id, i.keep ? false : i.done, i.doneAt);
    else if (i.keep) { if (i.doneAt) keepDone[i.id] = i.doneAt; else delete keepDone[i.id]; await save('keepDone', keepDone); }
    else await notion.setTaskItem(taskSpec, i.id, i.done);
    await persist(); await reschedule(); }
  catch (e) { Object.assign(i, prev); renderList(); render(); toast(e.message, true); }
}
async function deleteItem(id) {
  const i = items.find(x => x.id === id); if (!i) return;
  items = items.filter(x => x !== i); renderList(); render();
  try { await notion.removeItem(id); await persist(); await reschedule(); }
  catch (e) { items.push(i); renderList(); render(); toast(e.message, true); }
}
function openCapture(kind, text) {
  const as = anlaesse();
  capKind = kind || (view === 'shop' ? 'shop' : 'idea');
  $('cWhich').innerHTML = as.length ? as.map((a, n) => `<button type="button" class="chip${n === 0 ? ' on' : ''}" data-aid="${a.id}">${esc(a.icon || '📌')} ${esc(a.name)}</button>`).join('') : '<p class="sub">Noch kein Anlass – unten „Neue Gewohnheit / Anlass“, Art „Anlass“.</p>';
  const preStore = shopStore && shopStore !== ALL ? shopStore : storesList()[0];
  $('cStores').innerHTML = storesList().map(st => `<button type="button" class="chip${st === preStore ? ' on' : ''}" data-store="${esc(st)}">${storeIcon(st)} ${esc(st)}</button>`).join('');
  $('cText').value = text || ''; $('cKeep').checked = false; $('cDue').value = ''; capPhotos = [];
  capUI(); $('capture').showModal(); if (!text) setTimeout(() => $('cText').focus(), 50);
}

// ---------- editor ----------
const EMOJIS = ['🙏','📖','✝️','⛪','🕯️','🎵','💊','💧','🧪','🩺','❤️','🫀','🏃','🚶','🥾','🚴','🏋️','🧘','🛌','😴','🥗','🍎','🫖','🚭','🌱','🌳','🪴','🐔','🐐','🐕','🧹','🧺','🔧','🚗','🔥','🧱','📚','✍️','🗣️','🇮🇹','💻','📧','💰','📞','👨‍👩‍👧','🤝','☀️','🌙','⏰','✅','⭐','🎯'];
const HINT_NOTES = { Laut: 'Ton, Vibration und Pop-up oben auf dem Bildschirm.', Normal: 'Ton, nur in der Benachrichtigungsleiste.', Leise: 'Ohne Ton, nur in der Leiste.', Aus: 'Keine Erinnerung – nur in der Liste zum Abhaken.' };
let editing = null;
function openEditor(h) {
  editing = h ? { ...h } : { id: '', name: '', art: 'Gewohnheit', days: [...WEEKDAYS], time: '08:00', interval: 0, next: '', active: true, icon: '', order: habits.length + 1, hint: 'Laut', kind: 'bool', goal: 0, unit: '', steps: [] };
  $('fKind').innerHTML = KINDS.map(([k, n]) => `<button type="button" class="chip${(editing.kind || 'bool') === k ? ' on' : ''}" data-kind="${k}">${n}</button>`).join('');
  $('fGoal').value = editing.goal || ''; $('fUnit').value = editing.unit || ''; $('fSteps').value = (editing.steps || []).join('\n'); kindUI();
  $('fEmojis').innerHTML = EMOJIS.map(e => `<button type="button" class="${editing.icon === e ? 'on' : ''}" data-emoji="${e}">${e}</button>`).join('');
  $('fHint').innerHTML = HINTS.map(x => `<button type="button" class="chip${(editing.hint || 'Laut') === x ? ' on' : ''}" data-hint="${x}">${x}</button>`).join('');
  $('edTitle').textContent = h ? 'Bearbeiten' : 'Neu';
  $('fName').value = editing.name; $('fIcon').value = editing.icon; $('fTime').value = editing.time;
  $('fArt').value = editing.art; $('fMode').value = editing.interval ? 'interval' : 'days';
  $('fInterval').value = editing.interval || 90; $('fNext').value = editing.next || todayIso();
  $('fDays').innerHTML = WEEKDAYS.map(d => `<button type="button" class="chip${editing.days.includes(d) ? ' on' : ''}" data-day="${d}">${d}</button>`).join('');
  $('hintNote').textContent = HINT_NOTES[editing.hint || 'Laut'];
  $('killBtn').hidden = !h; $('killBtn').dataset.confirm = ''; $('killBtn').textContent = 'Löschen';
  $('delBtn').hidden = !h; $('delBtn').textContent = h && !h.active ? 'Aktivieren' : 'Pausieren';
  modeUI(); artUI(); $('editor').showModal();
}
function kindUI() { const b = $('fKind').querySelector('.on'), k = b ? b.dataset.kind : 'bool'; $('numBox').hidden = k !== 'num'; $('listBox').hidden = k !== 'list'; }
function artUI() { const a = $('fArt').value === 'Anlass'; $('anlassNote').hidden = !a; $('modeBox').hidden = a; if (a) { $('fMode').value = 'days'; modeUI(); } }
function modeUI() { const iv = $('fMode').value === 'interval'; $('daysBox').hidden = iv; $('intBox').hidden = !iv; }
async function saveEditor(e) {
  e.preventDefault();
  const hb = $('fHint').querySelector('.on');
  const kb = $('fKind').querySelector('.on');
  const h = { ...editing, name: $('fName').value.trim(), icon: $('fIcon').value.trim(), time: $('fTime').value, art: $('fArt').value, hint: hb ? hb.dataset.hint : 'Laut',
    kind: kb ? kb.dataset.kind : 'bool', goal: Number(String($('fGoal').value).replace(',', '.')) || 0, unit: $('fUnit').value.trim(),
    steps: $('fSteps').value.split('\n').map(x => x.trim()).filter(Boolean) };
  if (h.kind === 'list' && !h.steps.length) { toast('Bitte mindestens einen Schritt eintragen', true); return; }
  if (!h.name) { toast('Bitte einen Namen eingeben', true); return; }
  if ($('fMode').value === 'interval') { h.interval = Math.max(1, Number($('fInterval').value) || 1); h.next = $('fNext').value; h.days = []; }
  else { h.interval = 0; h.next = ''; h.days = [...$('fDays').querySelectorAll('.on')].map(b => b.dataset.day); if (!h.days.length && h.art !== 'Anlass') { toast('Mindestens einen Tag wählen', true); return; } }
  $('saveBtn').disabled = true;
  try {
    const old = h.id && habits.find(x => x.id === h.id);
    const saved = h.id ? await notion.updateHabit(h) : await notion.createHabit(cfg.habitDb, h);
    if (taskSpec && old && old.art === 'Anlass' && old.name !== saved.name) for (const i of items.filter(x => x.aid === saved.id)) await notion.setTaskAnlass(i.id, saved.name).catch(() => {});
    habits = habits.filter(x => x.id !== saved.id).concat(saved);
    $('editor').close(); await persist(); render(); await reschedule(); toast('Gespeichert');
  } catch (err) { toast('Konnte nicht speichern: ' + err.message, true); }
  $('saveBtn').disabled = false;
}
async function deleteHabit() {
  if (!editing || !editing.id) return;
  const b = $('killBtn');
  if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = notion.local ? 'Endgültig löschen?' : 'Wirklich löschen?'; return; }
  try {
    await notion.deleteHabit(editing.id);
    const id = editing.id;
    habits = habits.filter(x => x.id !== id); items = items.filter(i => i.aid !== id);
    for (const k of Object.keys(log)) if (k.startsWith(id + '|')) delete log[k];
    for (const k of Object.keys(queue)) if (k.startsWith(id + '|')) delete queue[k];
    delete history[id];
    $('editor').close(); await persist(); render(); await reschedule();
    toast(notion.local ? 'Gelöscht' : 'Gelöscht – liegt 30 Tage im Notion-Papierkorb');
  } catch (err) { toast('Löschen fehlgeschlagen: ' + err.message, true); }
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
async function migrateToNotion(client, ids) {
  const local = makeLocalStore(), data = await local.dump();
  if (!data.habits.length) return;
  toast('Übertrage ' + data.habits.length + ' Einträge nach Notion …');
  await client.ensureSchema(ids.habitDb);
  const map = {};
  for (const h of data.habits) { const n = await client.createHabit(ids.habitDb, h); map[h.id] = n.id; }
  await client.ensureSchema(ids.habitDb, ids.logDb);
  const logs = data.logs.filter(l => (l.done || l.value || l.note) && map[l.hid]);
  for (const l of logs) await client.createLog(ids.logDb, { id: map[l.hid], name: (data.habits.find(h => h.id === l.hid) || {}).name || '' }, l.date, l);
  if (data.items.length) {
    const listDb = await client.ensureListDb(ids.habitDb); ids.listDb = listDb;
    for (const i of data.items) if (map[i.aid] && !i.done) await client.createItem(listDb, map[i.aid], i.text, i.keep);
  }
  if ((data.shop || []).length) { const sdb = await client.ensureShopDb(ids.habitDb, true); for (const it of data.shop) if (!it.bought) await client.addShop(sdb, it.name, it.store); }
  if ((data.inbox || []).length) { const ib = await client.findInbox(ids.habitDb); for (const x of data.inbox) await client.capture(x.kind === 'task' ? ib.tasks : ib.ideas, x.kind, x.text, x.due); }
  toast('Übertragen: ' + data.habits.length + ' Einträge, ' + logs.length + ' Häkchen');
}
async function startLocal() {
  cfg = { token: '', habitDb: 'local', logDb: 'local', listDb: 'local', mode: 'local' }; await save('cfg', cfg);
  notion = makeLocalStore(); $('setup').hidden = true; $('main').hidden = false; $('addBtn').hidden = false;
  render(); await sync(true);
  if (!habits.length) toast('Tippe auf +, um deine erste Gewohnheit anzulegen');
}
async function finishSetup(token, ids) {
  const client = makeClient(token);
  if (migrateLocal) {
    try { await migrateToNotion(client, ids); migrateLocal = false; }
    catch (e) { toast('Übertragen fehlgeschlagen: ' + e.message + ' – deine Daten bleiben auf dem Handy.', true); return; }
    habits = []; log = {}; items = []; history = {}; histAt = 0; queue = {};
  }
  cfg = { token, habitDb: ids.habitDb, logDb: ids.logDb, listDb: ids.listDb || '', mode: 'notion' }; await save('cfg', cfg);
  notion = client; $('setup').hidden = true; $('main').hidden = false; $('addBtn').hidden = false; $('tokenIn').value = '';
  render(); await sync();
}

// ---------- wire up ----------
function bind() {
  $('days').addEventListener('click', e => { const b = e.target.closest('.day'); if (b) { sel = b.dataset.d; render(); } });
  $('list').addEventListener('click', e => {
    const rb = e.target.closest('[data-routine]'); if (rb) { longPressed = false; return openRoutine(rb.dataset.routine); }
    const c = e.target.closest('.chk'); if (c) {
      if (longPressed) { longPressed = false; return; }
      const h = habits.find(x => x.id === c.dataset.id);
      if (kindOf(h) === 'bool') setDone(c.dataset.id, sel, !isDone(h, sel)); else openEntry(h.id, sel);
      return; }
    const ed = e.target.closest('[data-edit]'); if (ed) openEditor(habits.find(x => x.id === ed.dataset.edit));
  });
  $('addBtn').addEventListener('click', () => { if (notion) openCapture(); });
  let lpTimer = null;
  $('list').addEventListener('pointerdown', e => { const c = e.target.closest('.chk'); if (!c || c.dataset.routine) return; clearTimeout(lpTimer); lpTimer = setTimeout(() => { longPressed = true; openEntry(c.dataset.id, sel); }, 550); });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) $('list').addEventListener(ev, () => clearTimeout(lpTimer));
  $('list').addEventListener('contextmenu', e => { if (e.target.closest('.chk')) e.preventDefault(); });
  $('eMinus').addEventListener('click', () => stepVal(-1)); $('ePlus').addEventListener('click', () => stepVal(1));
  $('eForm').addEventListener('submit', saveEntry);
  $('eCancel').addEventListener('click', () => $('entryDlg').close());
  $('eClear').addEventListener('click', async () => { const h = habits.find(x => x.id === entryHid); $('entryDlg').close(); await setEntry(entryHid, entryDate, { done: false, value: undefined, note: '', steps: [] }); if (h) toast('Eintrag zurückgesetzt'); });
  $('fKind').addEventListener('click', e => { const b = e.target.closest('[data-kind]'); if (!b) return; for (const x of $('fKind').children) x.classList.toggle('on', x === b); kindUI(); });
  $('fArt').addEventListener('change', artUI);
  const openL = e => { const b = e.target.closest('[data-list]'); if (b) openList(b.dataset.list); };
  $('occ').addEventListener('click', openL); $('occAll').addEventListener('click', openL);
  $('lItems').addEventListener('click', e => { const c = e.target.closest('[data-item]'); if (c) return toggleItem(c.dataset.item);
    const ph = e.target.closest('[data-iphoto]'); if (ph) return showPhotos('anlass', ph.dataset.iphoto);
    const ie = e.target.closest('[data-iedit]'); if (ie) return openItemEdit('anlass', ie.dataset.iedit); const x = e.target.closest('[data-del]'); if (x) deleteItem(x.dataset.del); });
  $('lForm').addEventListener('submit', e => { e.preventDefault(); addItem(listAid, $('lText').value, $('lKeep').checked); $('lText').value = ''; $('lKeep').checked = false; });
  $('lClose').addEventListener('click', () => $('listDlg').close());
  $('lEdit').addEventListener('click', () => { const a = habits.find(h => h.id === listAid); $('listDlg').close(); if (a) openEditor(a); });
  $('cWhich').addEventListener('click', e => { const b = e.target.closest('[data-aid]'); if (!b) return; for (const x of $('cWhich').children) x.classList.toggle('on', x === b); });
  $('cForm').addEventListener('submit', saveCapture);
  $('cKinds').addEventListener('click', e => { const b = e.target.closest('[data-cap]'); if (b) { capKind = b.dataset.cap; capUI(); } });
  $('cStores').addEventListener('click', e => { const b = e.target.closest('[data-store]'); if (!b) return; for (const x of $('cStores').children) x.classList.toggle('on', x === b); });
  $('stores').addEventListener('click', e => {
    if (e.target.closest('#addStore')) { $('storeName').value = ''; $('storeDlg').showModal(); return; }
    const b = e.target.closest('[data-store]'); if (b) { shopStore = b.dataset.store; render(); } });
  $('storeForm').addEventListener('submit', async e => { e.preventDefault(); const n = $('storeName').value.trim(); if (!n) return; cfg.extraStores = [...new Set([...(cfg.extraStores || []), n])]; await save('cfg', cfg); shopStore = n; $('storeDlg').close(); render(); });
  $('storeCancel').addEventListener('click', () => $('storeDlg').close());
  $('shopForm').addEventListener('submit', e => { e.preventDefault(); const v = $('shopText').value.trim(); if (!v) return;
    if (shopStore === ALL) { $('shopText').value = ''; renderSugg(); openCapture('shop', v); return; }
    $('shopText').value = ''; renderSugg(); addShopItem(v, shopStore); $('shopText').focus(); });
  $('shopText').addEventListener('input', renderSugg);
  $('shopSugg').addEventListener('click', e => { const b = e.target.closest('[data-again]'); if (!b) return; const i = shop.items.find(x => x.id === b.dataset.again); if (i) { $('shopText').value = ''; addShopItem(i.name, i.store); } });
  $('shopList').addEventListener('click', e => { const c = e.target.closest('[data-shop]'); if (c) return toggleShop(c.dataset.shop); const x = e.target.closest('[data-sdel]'); if (x) return deleteShop(x.dataset.sdel); const ph = e.target.closest('[data-sphoto]'); if (ph) return showPhotos('shop', ph.dataset.sphoto); const m = e.target.closest('[data-smove]'); if (m) openItemEdit('shop', m.dataset.smove); });
  $('moveStores').addEventListener('click', e => { const b = e.target.closest('[data-to]'); if (b) moveShop(b.dataset.to); });
  $('moveCancel').addEventListener('click', () => $('moveDlg').close());
  $('fileCam').addEventListener('change', onPhotoFile); $('fileGal').addEventListener('change', onPhotoFile);
  $('fileCam').addEventListener('cancel', () => { if (photoResolve) { photoResolve(null); photoResolve = null; } });
  $('fileGal').addEventListener('cancel', () => { if (photoResolve) { photoResolve(null); photoResolve = null; } });
  $('itemForm').addEventListener('submit', saveItemEdit);
  $('iCancel').addEventListener('click', () => $('itemDlg').close());
  $('iStores').addEventListener('click', e => { const b = e.target.closest('[data-store]'); if (!b) return; for (const x of $('iStores').children) x.classList.toggle('on', x === b); });
  for (const [btn, cam] of [['iCam', true], ['iGal', false]]) $(btn).addEventListener('click', async () => { const ed = itemEdit, bls = await pickPhotos(cam); if (bls && bls.length && itemEdit === ed) { ed.add.push(...bls); itemPhotoUI(); } });
  $('iThumbs').addEventListener('click', e => {
    const d = e.target.closest('[data-drop]'); if (d) { itemEdit.drop.add(Number(d.dataset.drop)); return itemPhotoUI(); }
    const u = e.target.closest('[data-unadd]'); if (u) { itemEdit.add.splice(Number(u.dataset.unadd), 1); return itemPhotoUI(); }
    const g = e.target.closest('[data-big]'); if (g) { $('pList').innerHTML = `<img src="${esc(g.dataset.big)}" alt="Foto">`; $('photoDlg').showModal(); } });
  for (const [btn, cam] of [['cCam', true], ['cGal', false]]) $(btn).addEventListener('click', async () => { const bls = await pickPhotos(cam); if (bls && bls.length) { capPhotos.push(...bls); capPhotoUI(); } });
  $('cThumbs').addEventListener('click', e => { const d = e.target.closest('[data-cdrop]'); if (d) { capPhotos.splice(Number(d.dataset.cdrop), 1); capPhotoUI(); } });
  $('pClose').addEventListener('click', () => $('photoDlg').close());
  $('later').addEventListener('click', e => { const b = e.target.closest('[data-routine]'); if (b) openRoutine(b.dataset.routine); });
  $('routineForm').addEventListener('submit', saveRoutine);
  $('rCancel').addEventListener('click', () => $('routineDlg').close());
  $('freq').addEventListener('click', e => { const b = e.target.closest('[data-again]'); if (!b) return; const i = shop.items.find(x => x.id === b.dataset.again); if (i) addShopItem(i.name, i.store); });
  $('shopDone').addEventListener('click', () => { for (const i of shop.items) if (i.bought) shopHidden.add(i.id); render(); toast('Eingekauft – erledigt'); });
  $('shopKeyBtn').addEventListener('click', async () => {
    const k = $('shopKey').value.trim();
    cfg.shopToken = k; cfg.shopDb = ''; shop = { items: [], stores: [] }; await save('cfg', cfg); $('shopKey').value = '';
    $('settings').close(); setView('shop'); toast(k ? 'Verbinde mit gemeinsamer Einkaufsliste …' : 'Einkaufsliste: wieder die eigene');
  });
  $('cNew').addEventListener('click', () => { $('capture').close(); openEditor(null); });
  $('cCancel').addEventListener('click', () => $('capture').close());
  $('syncBtn').addEventListener('click', () => { sync(); syncShop(); });
  $('fMode').addEventListener('change', modeUI);
  $('fDays').addEventListener('click', e => { const b = e.target.closest('.chip'); if (b) b.classList.toggle('on'); });
  $('fEmojis').addEventListener('click', e => { const b = e.target.closest('[data-emoji]'); if (!b) return; $('fIcon').value = b.dataset.emoji; for (const x of $('fEmojis').children) x.classList.toggle('on', x === b); });
  $('fHint').addEventListener('click', e => { const b = e.target.closest('.chip'); if (!b) return; for (const x of $('fHint').children) x.classList.toggle('on', x === b); $('hintNote').textContent = HINT_NOTES[b.dataset.hint]; });
  $('edForm').addEventListener('submit', saveEditor);
  $('cancelBtn').addEventListener('click', () => $('editor').close());
  $('delBtn').addEventListener('click', archiveHabit);
  $('killBtn').addEventListener('click', deleteHabit);
  $('tabs').addEventListener('click', e => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
  const det = e => { const b = e.target.closest('[data-detail]'); if (b) openDetail(habits.find(x => x.id === b.dataset.detail)); };
  $('allList').addEventListener('click', det); $('pausedList').addEventListener('click', det);
  $('dClose').addEventListener('click', () => $('detail').close());
  $('dEdit').addEventListener('click', () => { const h = habits.find(x => x.id === $('dEdit').dataset.id); $('detail').close(); if (h) openEditor(h); });
  $('histBtn').addEventListener('click', () => loadHistory(true));
  $('tokenForm').addEventListener('submit', connect);
  $('pages').addEventListener('click', e => { const b = e.target.closest('.pagebtn'); if (b) createIn(b.dataset.page); });
  $('backBtn').addEventListener('click', () => showSetup('stToken'));
  $('settingsBtn').addEventListener('click', () => {
    const loc = cfg.mode === 'local';
    $('setInfo').textContent = loc ? 'Gespeichert nur auf diesem Handy (ohne Notion).' : (lastSync ? 'Mit Notion · zuletzt abgeglichen: ' + new Date(lastSync).toLocaleString('de-DE') : 'Mit Notion · noch nicht abgeglichen');
    $('shopInfo').textContent = cfg.shopToken ? 'Verbunden mit einer gemeinsamen Einkaufsliste (eigener Schlüssel).' : 'Die Einkaufsliste liegt in deinem eigenen Notion bzw. auf dem Handy.';
    $('localBox').hidden = !loc; $('logoutBtn').hidden = loc; $('notionNote').hidden = loc; $('importBox').hidden = true; $('settings').showModal(); });
  $('localStart').addEventListener('click', startLocal);
  $('toNotion').addEventListener('click', () => { migrateLocal = true; $('settings').close(); showSetup('stToken'); $('setupMsg').textContent = 'Deine bisherigen Einträge werden nach dem Verbinden nach Notion übertragen.'; });
  $('exportBtn').addEventListener('click', async () => {
    const data = await makeLocalStore().dump();
    try { await navigator.clipboard.writeText(JSON.stringify({ app: 'habit', v: 1, ...data })); toast('Sicherung kopiert – z. B. in eine Notiz oder Mail an dich einfügen'); }
    catch (e) { toast('Kopieren nicht möglich', true); } });
  $('importShow').addEventListener('click', () => { $('importBox').hidden = false; $('importText').value = ''; });
  $('importBtn').addEventListener('click', async () => {
    let data; try { data = JSON.parse($('importText').value); } catch (e) { toast('Das ist keine gültige Sicherung', true); return; }
    if (!data || data.app !== 'habit' || !Array.isArray(data.habits)) { toast('Das ist keine gültige Sicherung', true); return; }
    await makeLocalStore().replace(data); notion = makeLocalStore(); habits = []; log = {}; items = []; history = {}; histAt = 0;
    $('settings').close(); await sync(true); toast('Sicherung eingespielt: ' + data.habits.length + ' Einträge'); });
  $('closeSet').addEventListener('click', () => $('settings').close());
  $('logoutBtn').addEventListener('click', async () => {
    if ($('logoutBtn').dataset.confirm !== '1') { $('logoutBtn').dataset.confirm = '1'; $('logoutBtn').textContent = 'Wirklich trennen?'; return; }
    cfg = { token: '', habitDb: '', logDb: '', mode: '' }; habits = []; log = {}; queue = {}; items = [];
    await save('cfg', cfg); await persist(); if (native) { const p = await LocalNotifications.getPending(); if (p.notifications.length) await LocalNotifications.cancel({ notifications: p.notifications.map(n => ({ id: n.id })) }); }
    $('settings').close(); $('logoutBtn').dataset.confirm = ''; $('logoutBtn').textContent = 'Notion trennen'; showSetup('stToken');
  });
  $('permBtn').addEventListener('click', () => reschedule());
  if (native) {
    App.addListener('appStateChange', ({ isActive }) => { if (isActive && notion) { if (sel < addDays(todayIso(), -6)) sel = todayIso(); sync(true); syncShop(true); } });
    ShareIn.addListener('shared', ({ text }) => { if (!text) return; if (!notion) { toast('Erst einrichten, dann teilen', true); return; } for (const d of ['editor', 'settings', 'detail', 'listDlg', 'entryDlg']) if ($(d).open) $(d).close(); if ($('capture').open) $('capture').close(); openCapture('idea', text); });
    App.addListener('backButton', () => { for (const d of ['editor', 'settings', 'detail', 'listDlg', 'capture', 'entryDlg', 'storeDlg', 'moveDlg', 'routineDlg', 'itemDlg', 'photoDlg']) if ($(d).open) { $(d).close(); return; } App.exitApp(); });
  }
}

(async function start() {
  bind();
  cfg = await load('cfg', cfg);
  habits = await load('habits', []); log = await load('log', {}); queue = await load('queue', {}); slots = await load('slots', {}); items = await load('items', []); keepDone = await load('keepDone', {}); routines = await load('routines', []); shop = await load('shop', shop);
  { const hs = await load('history', {}); history = hs.history || {}; histAt = hs.histAt || 0; }
  if (cfg.mode === 'local') notion = makeLocalStore(); else if (cfg.token) notion = makeClient(cfg.token);
  await setupNotifications();
  if (!cfg.token && cfg.mode !== 'local') { showSetup('stToken'); return; } $('main').hidden = false; render(); sync(true);
})();
