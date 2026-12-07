// Minimal Notion API client. Runs inside the Android app, where CapacitorHttp
// routes fetch() natively, so there is no browser CORS restriction.
const API = 'https://api.notion.com/v1';
const VERSION = '2022-06-28';

export const HABIT_DB_TITLE = 'Gewohnheiten';
export const LOG_DB_TITLE = 'Habit-Log';
export const LIST_DB_TITLE = 'Anlass-Liste';
export const SHOP_DB_TITLE = 'Einkaufsliste';
export const DEFAULT_STORES = ['Supermarkt', 'Gemüseladen', 'Baumarkt', 'Freitagsmarkt', 'Aus dem Ausland'];
export const DIARY_DB_TITLE = 'Tagebuch';
export const DEFAULT_TAGS = [['Familie', 'pink'], ['Freunde', 'orange'], ['Arbeit', 'blue'], ['Gemeinde', 'purple'], ['Hof', 'green'], ['Natur', 'brown'], ['Unterwegs', 'yellow'], ['Gedanke', 'gray']];
const IDEA_DB_TITLES = ['Notizen & Ideen', 'Ideen', 'Notizen'];
const TASK_DB_TITLES = ['Alle Aufgaben', 'Meine Aufgaben', 'Aufgaben', 'Tasks'];
const MY_TASKS_TITLE = 'Meine Aufgaben';
const INBOX_DB_TITLE = 'Eingang';
export const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
export const HINTS = ['Laut', 'Normal', 'Leise', 'Aus'];
export const KINDS = [['bool', 'Ja/Nein'], ['num', 'Zahl'], ['list', 'Checkliste']];
const KIND_OPTIONS = [{ name: 'Ja/Nein', color: 'default' }, { name: 'Zahl', color: 'blue' }, { name: 'Checkliste', color: 'purple' }];
const kindOf = name => (KINDS.find(k => k[1] === name) || KINDS[0])[0];
const kindName = k => (KINDS.find(x => x[0] === k) || KINDS[0])[1];
const parseSteps = s => { if (!s) return []; try { const a = JSON.parse(s); if (Array.isArray(a)) return a.map(Number).filter(n => !isNaN(n)); } catch (e) { } return String(s).split(',').map(x => parseInt(x, 10)).filter(n => !isNaN(n)); };
export const asEntry = v => (v && typeof v === 'object') ? v : { done: !!v };
const HINT_OPTIONS = [{ name: 'Laut', color: 'red' }, { name: 'Normal', color: 'blue' }, { name: 'Leise', color: 'gray' }, { name: 'Aus', color: 'default' }];

export class NotionError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

function photoOf(prop) {
  const f = prop && prop.files && prop.files[0]; if (!f) return null;
  const url = (f.file && f.file.url) || (f.external && f.external.url) || ''; return url ? { url, name: f.name || '' } : null;
}

export function makeClient(token) {
  async function req(method, path, body) {
    let res;
    try {
      res = await fetch(API + path, {
        method,
        headers: { Authorization: 'Bearer ' + token, 'Notion-Version': VERSION, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) { throw new NotionError(0, 'offline', 'Keine Internetverbindung'); }
    let data = null;
    try { data = await res.json(); } catch (e) { /* empty body */ }
    if (!res.ok) throw new NotionError(res.status, data && data.code, (data && data.message) || ('HTTP ' + res.status));
    return data;
  }

  async function queryAll(dbId, body = {}) {
    const out = []; let cursor;
    for (let i = 0; i < 200; i++) {
      const r = await req('POST', `/databases/${dbId}/query`, { page_size: 100, ...body, ...(cursor ? { start_cursor: cursor } : {}) });
      out.push(...r.results);
      if (!r.has_more) break;
      cursor = r.next_cursor;
    }
    return out;
  }

  const txt = arr => (arr || []).map(t => t.plain_text).join('');
  const rt = s => [{ type: 'text', text: { content: String(s || '') } }];

  function parseHabit(p) {
    const P = p.properties || {};
    return {
      id: p.id.replace(/-/g, ''),
      name: txt(P.Name && P.Name.title),
      art: (P.Art && P.Art.select && P.Art.select.name) || 'Gewohnheit',
      days: ((P.Tage && P.Tage.multi_select) || []).map(o => o.name).filter(d => WEEKDAYS.includes(d)),
      time: txt(P.Uhrzeit && P.Uhrzeit.rich_text).trim(),
      interval: (P['Intervall Tage'] && P['Intervall Tage'].number) || 0,
      next: (P['Nächste Fälligkeit'] && P['Nächste Fälligkeit'].date && P['Nächste Fälligkeit'].date.start || '').slice(0, 10),
      active: !!(P.Aktiv && P.Aktiv.checkbox),
      icon: txt(P.Symbol && P.Symbol.rich_text).trim(),
      order: (P.Reihenfolge && P.Reihenfolge.number) || 0,
      hint: (P.Hinweis && P.Hinweis.select && P.Hinweis.select.name) || 'Laut',
      kind: kindOf(P.Typ && P.Typ.select && P.Typ.select.name),
      goal: (P.Ziel && P.Ziel.number) || 0,
      unit: txt(P.Einheit && P.Einheit.rich_text).trim(),
      steps: txt(P.Schritte && P.Schritte.rich_text).split('\n').map(x => x.trim()).filter(Boolean),
    };
  }
  let hasHint = true, hasKinds = true, hasLogExtra = true;
  function logProps(e) {
    e = asEntry(e);
    return { Erledigt: { checkbox: !!e.done },
      ...(hasLogExtra ? { Wert: { number: e.value === undefined || e.value === null || e.value === '' ? null : Number(e.value) },
        Notiz: { rich_text: rt(e.note || '') }, Schritte: { rich_text: rt(e.steps && e.steps.length ? JSON.stringify(e.steps) : '') } } : {}) };
  }

  function habitProps(h) {
    return {
      Name: { title: rt(h.name) },
      Art: { select: { name: h.art || 'Gewohnheit' } },
      Tage: { multi_select: (h.days || []).map(name => ({ name })) },
      Uhrzeit: { rich_text: rt(h.time) },
      'Intervall Tage': { number: h.interval ? Number(h.interval) : null },
      'Nächste Fälligkeit': { date: h.next ? { start: h.next } : null },
      Aktiv: { checkbox: h.active !== false },
      Symbol: { rich_text: rt(h.icon) },
      Reihenfolge: { number: Number(h.order) || 0 },
      ...(hasHint ? { Hinweis: { select: { name: h.hint || 'Laut' } } } : {}),
      ...(hasKinds ? { Typ: { select: { name: kindName(h.kind) } }, Ziel: { number: h.goal ? Number(h.goal) : null },
        Einheit: { rich_text: rt(h.unit || '') }, Schritte: { rich_text: rt((h.steps || []).join('\n')) } } : {}),
    };
  }

  return {
    me: () => req('GET', '/users/me'),

    async findDatabases() {
      let results = [];
      for (const q of [HABIT_DB_TITLE, LOG_DB_TITLE, '']) {
        try {
          const r = await req('POST', '/search', { query: q, filter: { property: 'object', value: 'database' }, page_size: 100 });
          results = results.concat(r.results || []);
        } catch (e) { if (e.status === 401) throw e; }
      }
      const byTitle = t => results.find(d => txt(d.title).trim() === t);
      const habit = byTitle(HABIT_DB_TITLE), log = byTitle(LOG_DB_TITLE);
      return { habitDb: habit && habit.id, logDb: log && log.id };
    },

    // Looks inside a page (and one level of sub-pages) for the two databases.
    async findInPage(pageId) {
      const found = {};
      const scan = async (id, depth) => {
        let cursor;
        do {
          const r = await req('GET', `/blocks/${id}/children?page_size=100` + (cursor ? '&start_cursor=' + cursor : ''));
          for (const b of r.results) {
            if (b.type === 'child_database') {
              const t = (b.child_database.title || '').trim();
              if (t === HABIT_DB_TITLE && !found.habitDb) found.habitDb = b.id;
              if (t === LOG_DB_TITLE && !found.logDb) found.logDb = b.id;
            } else if (b.type === 'child_page' && depth < 1) await scan(b.id, depth + 1);
          }
          cursor = r.has_more ? r.next_cursor : null;
        } while (cursor);
      };
      await scan(pageId, 0);
      return found;
    },

    async listPages() {
      const r = await req('POST', '/search', { filter: { property: 'object', value: 'page' }, page_size: 50 });
      return r.results.filter(p => p.parent && p.parent.type !== 'database_id').map(p => {
        const tp = Object.values(p.properties || {}).find(x => x.type === 'title');
        return { id: p.id, title: (tp && txt(tp.title)) || 'Ohne Titel' };
      });
    },

    async createDatabases(pageId) {
      const habit = await req('POST', '/databases', {
        parent: { type: 'page_id', page_id: pageId },
        title: rt(HABIT_DB_TITLE),
        properties: {
          Name: { title: {} },
          Art: { select: { options: [{ name: 'Gewohnheit', color: 'pink' }, { name: 'Aufgabe', color: 'orange' }] } },
          Tage: { multi_select: { options: WEEKDAYS.map(name => ({ name })) } },
          Uhrzeit: { rich_text: {} },
          'Intervall Tage': { number: {} },
          'Nächste Fälligkeit': { date: {} },
          Aktiv: { checkbox: {} },
          Symbol: { rich_text: {} },
          Reihenfolge: { number: {} },
          Hinweis: { select: { options: HINT_OPTIONS } },
          Typ: { select: { options: KIND_OPTIONS } }, Ziel: { number: {} }, Einheit: { rich_text: {} }, Schritte: { rich_text: {} },
        },
      });
      const log = await req('POST', '/databases', {
        parent: { type: 'page_id', page_id: pageId },
        title: rt(LOG_DB_TITLE),
        properties: {
          Eintrag: { title: {} },
          Datum: { date: {} },
          Erledigt: { checkbox: {} },
          Gewohnheit: { relation: { database_id: habit.id, type: 'dual_property', dual_property: {} } },
          Wert: { number: {} }, Notiz: { rich_text: {} }, Schritte: { rich_text: {} },
        },
      });
      return { habitDb: habit.id, logDb: log.id };
    },

    // Adds the "Hinweis" column to databases created before it existed.
    async ensureSchema(dbId, logDbId) {
      const fix = async (id, want) => {
        const db = await req('GET', `/databases/${id}`);
        const miss = {}; for (const k of Object.keys(want)) if (!db.properties || !db.properties[k]) miss[k] = want[k];
        if (Object.keys(miss).length) await req('PATCH', `/databases/${id}`, { properties: miss });
      };
      try { await fix(dbId, { Hinweis: { select: { options: HINT_OPTIONS } } }); hasHint = true; } catch (e) { if (e.code === 'offline') throw e; hasHint = false; }
      try { await fix(dbId, { Typ: { select: { options: KIND_OPTIONS } }, Ziel: { number: {} }, Einheit: { rich_text: {} }, Schritte: { rich_text: {} } }); hasKinds = true; } catch (e) { if (e.code === 'offline') throw e; hasKinds = false; }
      if (logDbId) { try { await fix(logDbId, { Wert: { number: {} }, Notiz: { rich_text: {} }, Schritte: { rich_text: {} } }); hasLogExtra = true; } catch (e) { if (e.code === 'offline') throw e; hasLogExtra = false; } }
    },

    // ---- Anlässe: things to remember/bring for an occasion ----
    async ensureListDb(habitDbId) {
      const r = await req('POST', '/search', { query: LIST_DB_TITLE, filter: { property: 'object', value: 'database' }, page_size: 20 });
      const hit = (r.results || []).find(d => txt(d.title).trim() === LIST_DB_TITLE);
      if (hit) return hit.id;
      const db = await req('GET', `/databases/${habitDbId}`);
      if (!db.parent || db.parent.type !== 'page_id') throw new NotionError(0, 'no_parent', 'Kein Platz für die Anlass-Liste gefunden');
      const made = await req('POST', '/databases', {
        parent: { type: 'page_id', page_id: db.parent.page_id },
        title: rt(LIST_DB_TITLE),
        properties: {
          Eintrag: { title: {} },
          Anlass: { relation: { database_id: habitDbId, type: 'single_property', single_property: {} } },
          Erledigt: { checkbox: {} },
          'Erledigt am': { date: {} },
          Dauerhaft: { checkbox: {} },
        },
      });
      return made.id;
    },
    async listItems(dbId) {
      return (await queryAll(dbId)).filter(p => !p.archived && !p.in_trash).map(p => {
        const P = p.properties || {};
        const rel = P.Anlass && P.Anlass.relation && P.Anlass.relation[0];
        return {
          id: p.id.replace(/-/g, ''),
          aid: rel ? rel.id.replace(/-/g, '') : '',
          text: txt(P.Eintrag && P.Eintrag.title),
          done: !!(P.Erledigt && P.Erledigt.checkbox),
          doneAt: (P['Erledigt am'] && P['Erledigt am'].date && P['Erledigt am'].date.start || '').slice(0, 10),
          keep: !!(P.Dauerhaft && P.Dauerhaft.checkbox),
        };
      }).filter(i => i.aid);
    },
    createItem: (dbId, aid, text, keep) => req('POST', '/pages', { parent: { database_id: dbId }, properties: {
      Eintrag: { title: rt(text) }, Anlass: { relation: [{ id: aid }] }, Dauerhaft: { checkbox: !!keep }, Erledigt: { checkbox: false } } }).then(p => p.id.replace(/-/g, '')),
    setItem: (id, done, doneAt) => req('PATCH', `/pages/${id}`, { properties: { Erledigt: { checkbox: done }, 'Erledigt am': { date: doneAt ? { start: doneAt } : null } } }),
    removeItem: (id) => req('PATCH', `/pages/${id}`, { archived: true }),

    // ---- occasion items kept as tasks in "Alle Aufgaben" (property "Anlass") ----
    async createMyTasks(habitDbId) {
      if (!habitDbId) return null;
      const made = await req('POST', '/databases', { parent: { type: 'page_id', page_id: await this.parentPageOf(habitDbId) }, title: rt(MY_TASKS_TITLE),
        properties: { Aufgabe: { title: {} }, Erledigt: { checkbox: {} }, Frist: { date: {} }, Heute: { checkbox: {} }, Notiz: { rich_text: {} } } });
      return made.id.replace(/-/g, '');
    },
    async taskSetup(habitDbId) {
      const dbId = await this.findDbByTitles(TASK_DB_TITLES) || await this.createMyTasks(habitDbId); if (!dbId) return null;
      let db = await req('GET', `/databases/${dbId}`);
      const P = db.properties || {}, names = Object.keys(P);
      const title = names.find(n => P[n].type === 'title'); if (!title) return null;
      if (!P.Anlass) { db = await req('PATCH', `/databases/${dbId}`, { properties: { Anlass: { select: {} } } }); }
      else if (P.Anlass.type !== 'select') return null;
      const spec = { db: dbId, title, status: null, check: null, keep: null, note: P.Notiz && P.Notiz.type === 'rich_text' ? 'Notiz' : null, photo: null,
        due: ['Due date', 'Frist', 'Fällig am'].find(n => P[n] && P[n].type === 'date') || null, today: P.Heute && P.Heute.type === 'checkbox' ? 'Heute' : null };
      try { const add = {}; if (!P.Foto) add.Foto = { files: {} }; if (!P.Fotos) add.Fotos = { number: {} }; if (Object.keys(add).length) await req('PATCH', `/databases/${dbId}`, { properties: add }); spec.photo = 'Foto'; spec.count = 'Fotos'; } catch (e) { if (e.code === 'offline') throw e; }
      if (P.Foto && P.Foto.type !== 'files') spec.photo = null;
      const st = names.find(n => P[n].type === 'status');
      if (st) {
        const s = P[st].status, byId = Object.fromEntries((s.options || []).map(o => [o.id, o.name]));
        const grp = g => { const x = (s.groups || []).find(y => y.name === g); return x && x.option_ids.length ? byId[x.option_ids[0]] : ''; };
        const done = grp('Complete'), open = grp('To-do') || ((s.options || [])[0] || {}).name;
        if (done && open) spec.status = { name: st, done, open, prog: grp('In progress') };
      }
      if (!spec.status) spec.check = ['Erledigt', 'Done', 'Fertig'].find(n => P[n] && P[n].type === 'checkbox') || null;
      if (!spec.status && !spec.check) return null;
      if (P.Routine && P.Routine.type === 'checkbox') spec.keep = 'Routine';
      return spec;
    },
    async taskItems(spec) {
      const recent = { timestamp: 'last_edited_time', last_edited_time: { past_week: {} } };
      const notDone = spec.status ? { property: spec.status.name, status: { does_not_equal: spec.status.done } } : { property: spec.check, checkbox: { equals: false } };
      const pages = await queryAll(spec.db, { filter: { and: [{ property: 'Anlass', select: { is_not_empty: true } }, { or: [notDone, recent] }] } });
      return pages.filter(p => !p.archived && !p.in_trash).map(p => {
        const Q = p.properties || {};
        const done = spec.status ? ((Q[spec.status.name] || {}).status || {}).name === spec.status.done : !!(Q[spec.check] || {}).checkbox;
        return { id: p.id.replace(/-/g, ''), anlass: ((Q.Anlass || {}).select || {}).name || '', text: txt(Q[spec.title] && Q[spec.title].title),
          done, doneAt: done ? (p.last_edited_time || '').slice(0, 10) : '', keep: !!(spec.keep && (Q[spec.keep] || {}).checkbox),
          note: spec.note ? txt((Q[spec.note] || {}).rich_text) : '', photo: spec.photo ? photoOf(Q[spec.photo]) : null, nPhotos: spec.count ? (Q[spec.count] || {}).number || 0 : 0 };
      });
    },
    createTaskItem: (spec, anlass, text, keep, note) => req('POST', '/pages', { parent: { database_id: spec.db }, properties: {
      [spec.title]: { title: rt(text) }, Anlass: { select: { name: anlass } }, ...(keep && spec.keep ? { [spec.keep]: { checkbox: true } } : {}),
      ...(note && spec.note ? { [spec.note]: { rich_text: rt(note) } } : {}) } }).then(p => p.id.replace(/-/g, '')),
    editTaskItem: (spec, id, it) => req('PATCH', `/pages/${id}`, { properties: { [spec.title]: { title: rt(it.text) }, ...(spec.note ? { [spec.note]: { rich_text: rt(it.note || '') } } : {}),
      ...(spec.due && it.due !== undefined ? { [spec.due]: { date: it.due ? { start: it.due } : null } } : {}) } }),
    // private tasks ("Nur ich"): open, not a routine, not tied to an occasion
    async myTasks(spec) {
      const notDone = spec.status ? { property: spec.status.name, status: { does_not_equal: spec.status.done } } : { property: spec.check, checkbox: { equals: false } };
      const and = [notDone, { property: 'Anlass', select: { is_empty: true } }];
      if (spec.keep) and.push({ property: spec.keep, checkbox: { equals: false } });
      const pages = await queryAll(spec.db, { filter: { and } });
      return pages.filter(p => !p.archived && !p.in_trash).map(p => {
        const Q = p.properties || {};
        return { id: p.id.replace(/-/g, ''), text: txt(Q[spec.title] && Q[spec.title].title),
          due: spec.due ? (((Q[spec.due] || {}).date || {}).start || '').slice(0, 10) : '', today: spec.today ? !!(Q[spec.today] || {}).checkbox : false,
          prog: !!(spec.status && spec.status.prog && ((Q[spec.status.name] || {}).status || {}).name === spec.status.prog),
          note: spec.note ? txt((Q[spec.note] || {}).rich_text) : '', photo: spec.photo ? photoOf(Q[spec.photo]) : null, nPhotos: spec.count ? (Q[spec.count] || {}).number || 0 : 0 };
      }).filter(t => t.text);
    },
    createMyTask: (spec, text, note, due) => req('POST', '/pages', { parent: { database_id: spec.db }, properties: {
      [spec.title]: { title: rt(text) }, ...(note && spec.note ? { [spec.note]: { rich_text: rt(note) } } : {}), ...(due && spec.due ? { [spec.due]: { date: { start: due } } } : {}) } }).then(p => p.id.replace(/-/g, '')),
    setTaskItem: (spec, id, done) => req('PATCH', `/pages/${id}`, { properties: spec.status
      ? { [spec.status.name]: { status: { name: done ? spec.status.done : spec.status.open } } } : { [spec.check]: { checkbox: !!done } } }),
    setTaskAnlass: (id, anlass) => req('PATCH', `/pages/${id}`, { properties: { Anlass: { select: { name: anlass } } } }),

    // ---- routines in "Alle Aufgaben" (checkbox Routine) with a Logbuch database ----
    async routineSetup() {
      const dbId = await this.findDbByTitles(TASK_DB_TITLES); if (!dbId) return null;
      const P = (await req('GET', `/databases/${dbId}`)).properties || {}, names = Object.keys(P);
      if (!P.Routine || P.Routine.type !== 'checkbox') return null;
      const days = names.find(n => /^Alle\s*(…|\.\.\.)\s*Tage$/.test(n) && P[n].type === 'number');
      const km = names.find(n => /^Alle\s*(…|\.\.\.)\s*km$/.test(n) && P[n].type === 'number') || null;
      const logRel = names.find(n => P[n].type === 'relation' && /logbuch/i.test(n));
      if (!days || !logRel) return null;
      const logDb = P[logRel].relation.database_id.replace(/-/g, '');
      const L = (await req('GET', `/databases/${logDb}`)).properties || {}, ln = Object.keys(L);
      const spec = { db: dbId, title: names.find(n => P[n].type === 'title'), days, km, logDb, fixed: P['Fester Tag'] && P['Fester Tag'].type === 'select' ? 'Fester Tag' : null,
        lTitle: ln.find(n => L[n].type === 'title'), lDate: ln.find(n => L[n].type === 'date'),
        lKm: ln.find(n => L[n].type === 'number' && /km/i.test(n)) || null,
        lDevice: ln.find(n => L[n].type === 'select' && /ger(ä|a)t|auto|device/i.test(n)) || null,
        lRel: ln.find(n => L[n].type === 'relation' && L[n].relation.database_id.replace(/-/g, '') === dbId.replace(/-/g, '')) };
      return spec.lTitle && spec.lDate && spec.lRel ? spec : null;
    },
    async routines(spec) {
      const [tasks, logs] = await Promise.all([
        queryAll(spec.db, { filter: { property: 'Routine', checkbox: { equals: true } } }),
        queryAll(spec.logDb)]);
      const last = {}, car = {};
      for (const p of logs) {
        if (p.archived || p.in_trash) continue;
        const Q = p.properties || {}, d = ((Q[spec.lDate] || {}).date || {}).start || '', k = spec.lKm ? (Q[spec.lKm] || {}).number : null;
        const dev = spec.lDevice ? ((Q[spec.lDevice] || {}).select || {}).name || '' : '';
        if (dev && k != null && (!car[dev] || k > car[dev])) car[dev] = k;
        for (const r of ((Q[spec.lRel] || {}).relation || [])) {
          const id = r.id.replace(/-/g, ''), x = last[id] || (last[id] = { date: '', km: null, device: '' });
          if (dev && d >= (x.devDate || '')) { x.device = dev; x.devDate = d; }
          if (d && d.slice(0, 10) > x.date) x.date = d.slice(0, 10);
          if (k != null && (x.km == null || k > x.km)) x.km = k;
        }
      }
      return tasks.filter(p => !p.archived && !p.in_trash).map(p => {
        const Q = p.properties || {}, id = p.id.replace(/-/g, ''), l = last[id] || { date: '', km: null, device: '' };
        const every = (Q[spec.days] || {}).number || 0, everyKm = spec.km ? (Q[spec.km] || {}).number || 0 : 0;
        return { id, name: txt(Q[spec.title] && Q[spec.title].title), every, everyKm, lastDate: l.date, lastKm: l.km, device: l.device, fixed: spec.fixed ? ((Q[spec.fixed] || {}).select || {}).name || '' : '', curKm: l.device ? car[l.device] ?? null : null };
      }).filter(r => r.every || r.everyKm);
    },
    logRoutine: (spec, r, date, km, device) => req('POST', '/pages', { parent: { database_id: spec.logDb }, properties: {
      [spec.lTitle]: { title: rt(r.name + (device && !r.device ? ' – ' + device : '')) }, [spec.lDate]: { date: { start: date } }, [spec.lRel]: { relation: [{ id: r.id }] },
      ...(spec.lKm && km ? { [spec.lKm]: { number: km } } : {}), ...(spec.lDevice && (device || r.device) ? { [spec.lDevice]: { select: { name: device || r.device } } } : {}) } }),

    // ---- generic helpers ----
    async findDbByTitles(titles) {
      for (const t of titles) {
        const r = await req('POST', '/search', { query: t, filter: { property: 'object', value: 'database' }, page_size: 20 });
        const hit = (r.results || []).find(d => txt(d.title).replace(/^\W+\s*/u, '').trim() === t || txt(d.title).trim() === t);
        if (hit) return hit.id;
      }
      return '';
    },
    async parentPageOf(dbId) {
      const db = await req('GET', `/databases/${dbId}`);
      if (!db.parent || db.parent.type !== 'page_id') throw new NotionError(0, 'no_parent', 'Kein Platz gefunden');
      return db.parent.page_id;
    },

    // ---- shopping list ----
    async ensureShopDb(habitDbId, mayCreate) {
      const id = await this.findDbByTitles([SHOP_DB_TITLE]);
      if (id || !mayCreate) return id;
      const made = await req('POST', '/databases', {
        parent: { type: 'page_id', page_id: await this.parentPageOf(habitDbId) },
        title: rt(SHOP_DB_TITLE),
        properties: {
          Artikel: { title: {} },
          Laden: { select: { options: DEFAULT_STORES.map(name => ({ name })) } },
          Gekauft: { checkbox: {} },
          'Gekauft am': { date: {} },
          Anzahl: { number: {} },
        },
      });
      return made.id;
    },
    async shop(dbId) {
      const db = await req('GET', `/databases/${dbId}`);
      const opts = (db.properties && db.properties.Laden && db.properties.Laden.select && db.properties.Laden.select.options || []).map(o => o.name);
      const items = (await queryAll(dbId)).filter(p => !p.archived && !p.in_trash).map(p => {
        const P = p.properties || {};
        return { id: p.id.replace(/-/g, ''), name: txt(P.Artikel && P.Artikel.title), store: (P.Laden && P.Laden.select && P.Laden.select.name) || '',
          bought: !!(P.Gekauft && P.Gekauft.checkbox), boughtAt: (P['Gekauft am'] && P['Gekauft am'].date && P['Gekauft am'].date.start || '').slice(0, 10),
          count: (P.Anzahl && P.Anzahl.number) || 0, note: txt(P.Notiz && P.Notiz.rich_text), photo: photoOf(P.Foto), nPhotos: (P.Fotos && P.Fotos.number) || 0, art: (P.Art && P.Art.select && P.Art.select.name) || '' };
      }).filter(i => i.name);
      return { items, stores: opts };
    },
    addShop: (dbId, name, store, note, art) => req('POST', '/pages', { parent: { database_id: dbId }, properties: {
      Artikel: { title: rt(name) }, Laden: { select: { name: store } }, Gekauft: { checkbox: false }, Anzahl: { number: 0 }, ...(note ? { Notiz: { rich_text: rt(note) } } : {}), ...(art ? { Art: { select: { name: art } } } : {}) } }).then(p => p.id.replace(/-/g, '')),
    setShop: (id, it) => req('PATCH', `/pages/${id}`, { properties: { Gekauft: { checkbox: !!it.bought },
      'Gekauft am': { date: it.boughtAt ? { start: it.boughtAt } : null }, Anzahl: { number: it.count || 0 }, ...(it.store ? { Laden: { select: { name: it.store } } } : {}) } }),
    removeShop: (id) => req('PATCH', `/pages/${id}`, { archived: true }),
    editShop: (id, it) => req('PATCH', `/pages/${id}`, { properties: { Artikel: { title: rt(it.name) }, Notiz: { rich_text: rt(it.note || '') }, ...(it.store ? { Laden: { select: { name: it.store } } } : {}), ...(it.art ? { Art: { select: { name: it.art } } } : {}) } }),

    // ---- notes & photos ----
    async dbPropNames(dbId) { return Object.keys((await req('GET', `/databases/${dbId}`)).properties || {}); },
    async ensureProps(dbId, want) {
      const P = (await req('GET', `/databases/${dbId}`)).properties || {};
      const missing = Object.fromEntries(Object.entries(want).filter(([k]) => !P[k]));
      if (Object.keys(missing).length) await req('PATCH', `/databases/${dbId}`, { properties: missing });
      return true;
    },
    uploadPhoto(blob, name) { return this.uploadFile(blob, name, 'image/jpeg'); },
    async uploadFile(blob, name, type) {
      const fu = await req('POST', '/file_uploads', { mode: 'single_part', filename: name, content_type: type });
      const fd = new FormData(); fd.append('file', new File([blob], name, { type }));
      let res;
      try { res = await fetch(API + `/file_uploads/${fu.id}/send`, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Notion-Version': VERSION }, body: fd }); }
      catch (e) { throw new NotionError(0, 'offline', 'Keine Internetverbindung'); }
      if (!res.ok) { let d = null; try { d = await res.json(); } catch (e) { } throw new NotionError(res.status, d && d.code, (d && d.message) || 'Upload fehlgeschlagen'); }
      return fu.id;
    },
    setPhoto: (pageId, prop, uploadId, name) => req('PATCH', `/pages/${pageId}`, { properties: { [prop]: { files: uploadId ? [{ type: 'file_upload', file_upload: { id: uploadId }, name }] : [] } } }).then(p => photoOf(p.properties && p.properties[prop])),
    async listPhotoBlocks(pageId) {
      const r = await req('GET', `/blocks/${pageId}/children?page_size=100`);
      return (r.results || []).filter(b => b.type === 'image' && !b.archived && !b.in_trash)
        .map(b => ({ block: b.id, url: (b.image.file && b.image.file.url) || (b.image.external && b.image.external.url) || '' })).filter(x => x.url);
    },
    removeBlock: (id) => req('DELETE', `/blocks/${id}`),
    setCount: (pageId, prop, n) => req('PATCH', `/pages/${pageId}`, { properties: { [prop]: { number: n } } }),
    addPhotoBlock: (pageId, uploadId) => req('PATCH', `/blocks/${pageId}/children`, { children: [{ object: 'block', type: 'image', image: { type: 'file_upload', file_upload: { id: uploadId } } }] }),

    // ---- Tagebuch: moments with text, tags, photos and short clips ----
    // Text sits in the "Text" property (so the list needs no extra calls); photos and clips are blocks in the page.
    async ensureDiaryDb(habitDbId) {
      const id = await this.findDbByTitles([DIARY_DB_TITLE]);
      if (id) return id;
      const made = await req('POST', '/databases', {
        parent: { type: 'page_id', page_id: await this.parentPageOf(habitDbId) },
        title: rt(DIARY_DB_TITLE),
        properties: {
          Moment: { title: {} },
          Datum: { date: {} },
          Text: { rich_text: {} },
          Tags: { multi_select: { options: DEFAULT_TAGS.map(([name, color]) => ({ name, color })) } },
          Medien: { number: {} },
        },
      });
      return made.id;
    },
    async diary(dbId, from) {
      const db = await req('GET', `/databases/${dbId}`);
      const tags = ((db.properties && db.properties.Tags && db.properties.Tags.multi_select && db.properties.Tags.multi_select.options) || []).map(o => ({ id: o.id, name: o.name, color: o.color }));
      const titleKey = Object.keys(db.properties || {}).find(k => db.properties[k].type === 'title') || 'Moment';
      const rows = await queryAll(dbId, { filter: { property: 'Datum', date: { on_or_after: from } }, sorts: [{ property: 'Datum', direction: 'descending' }] });
      const entries = rows.filter(p => !p.archived && !p.in_trash).map(p => {
        const P = p.properties || {};
        return { id: p.id.replace(/-/g, ''), title: txt(P[titleKey] && P[titleKey].title), text: txt(P.Text && P.Text.rich_text),
          at: (P.Datum && P.Datum.date && P.Datum.date.start) || p.created_time, tags: ((P.Tags && P.Tags.multi_select) || []).map(o => o.name),
          media: (P.Medien && P.Medien.number) || 0, url: p.url };
      });
      return { entries, tags, titleKey };
    },
    diaryProps(e, titleKey) {
      const chunks = []; const t = String(e.text || ''); for (let i = 0; i < t.length && chunks.length < 50; i += 1900) chunks.push({ type: 'text', text: { content: t.slice(i, i + 1900) } });
      return { [titleKey || 'Moment']: { title: rt(e.title) }, Datum: { date: { start: e.at } }, Text: { rich_text: chunks },
        Tags: { multi_select: (e.tags || []).map(name => ({ name })) }, Medien: { number: e.media || 0 } };
    },
    addDiary(dbId, e, titleKey) { return req('POST', '/pages', { parent: { database_id: dbId }, properties: this.diaryProps(e, titleKey) }).then(p => ({ id: p.id.replace(/-/g, ''), url: p.url })); },
    editDiary(id, e, titleKey) { return req('PATCH', `/pages/${id}`, { properties: this.diaryProps(e, titleKey) }); },
    removeDiary: (id) => req('PATCH', `/pages/${id}`, { archived: true }),
    // Adds a tag to the list in Notion right away (existing tags are passed back unchanged).
    addDiaryTag: (dbId, tags, name) => req('PATCH', `/databases/${dbId}`, { properties: { Tags: { multi_select: { options: [...tags.map(t => ({ id: t.id, name: t.name, color: t.color })), { name }] } } } })
      .then(db => ((db.properties.Tags.multi_select || {}).options || []).map(o => ({ id: o.id, name: o.name, color: o.color }))),
    addVideoBlock: (pageId, uploadId) => req('PATCH', `/blocks/${pageId}/children`, { children: [{ object: 'block', type: 'video', video: { type: 'file_upload', file_upload: { id: uploadId } } }] }),
    async listMediaBlocks(pageId) {
      const r = await req('GET', `/blocks/${pageId}/children?page_size=100`);
      return (r.results || []).filter(b => (b.type === 'image' || b.type === 'video') && !b.archived && !b.in_trash)
        .map(b => { const m = b[b.type]; return { type: b.type, url: (m.file && m.file.url) || (m.external && m.external.url) || '' }; }).filter(x => x.url);
    },
    // Largest file this workspace accepts (free: 5 MiB). Falls back to 5 MiB if Notion does not say.
    async maxUpload() {
      try { const me = await req('GET', '/users/me'); const n = me && me.bot && me.bot.workspace_limits && me.bot.workspace_limits.max_file_upload_size_in_bytes; return n || 5242880; }
      catch (e) { if (e.code === 'offline') throw e; return 5242880; }
    },

    // ---- quick capture: idea / task ----
    async findInbox(habitDbId) {
      let ideas = await this.findDbByTitles(IDEA_DB_TITLES), tasks = await this.findDbByTitles(TASK_DB_TITLES) || await this.createMyTasks(habitDbId).catch(() => null);
      if (!ideas || !tasks) {
        let inbox = await this.findDbByTitles([INBOX_DB_TITLE]);
        if (!inbox && habitDbId) {
          const made = await req('POST', '/databases', { parent: { type: 'page_id', page_id: await this.parentPageOf(habitDbId) }, title: rt(INBOX_DB_TITLE),
            properties: { Titel: { title: {} }, Art: { select: { options: [{ name: 'Idee', color: 'yellow' }, { name: 'Aufgabe', color: 'blue' }] } }, Frist: { date: {} } } });
          inbox = made.id;
        }
        return { ideas: ideas || inbox, tasks: tasks || inbox, fallback: true };
      }
      return { ideas, tasks };
    },
    async capture(dbId, kind, text, due) {
      const db = await req('GET', `/databases/${dbId}`);
      const props = db.properties || {};
      const titleKey = Object.keys(props).find(k => props[k].type === 'title');
      const lines = String(text).trim().split('\n');
      const url = (text.match(/https?:\/\/\S+/) || [])[0];
      let title = lines[0].trim(); if (title === url && lines[1]) title = lines[1].trim();
      title = title.slice(0, 180) || 'Notiz';
      const p = { [titleKey]: { title: rt(title) } };
      if (props.Art && props.Art.type === 'select') p.Art = { select: { name: kind === 'task' ? 'Aufgabe' : 'Idee' } };
      if (due) { const dk = ['Due date', 'Frist', 'Fällig', 'Datum'].find(k => props[k] && props[k].type === 'date'); if (dk) p[dk] = { date: { start: due } }; }
      const rest = String(text).trim();
      const children = rest !== title ? [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: rest.slice(0, 1900), link: url && rest === url ? { url } : null } }] } }] : [];
      if (url && rest !== url) children.push({ object: 'block', type: 'bookmark', bookmark: { url } });
      return req('POST', '/pages', { parent: { database_id: dbId }, properties: p, children }).then(pg => ({ id: pg.id.replace(/-/g, ''), photoProp: props.Foto && props.Foto.type === 'files' ? 'Foto' : null }));
    },

    async habits(dbId) { return (await queryAll(dbId)).filter(p => !p.archived && !p.in_trash).map(parseHabit); },
    createHabit: (dbId, h) => req('POST', '/pages', { parent: { database_id: dbId }, properties: habitProps(h) }).then(parseHabit),
    updateHabit: (h) => req('PATCH', `/pages/${h.id}`, { properties: habitProps(h) }).then(parseHabit),
    deleteHabit: (id) => req('PATCH', `/pages/${id}`, { archived: true }),
    setNext: (id, next) => req('PATCH', `/pages/${id}`, { properties: { 'Nächste Fälligkeit': { date: next ? { start: next } : null } } }),

    async log(dbId, from) {
      const rows = await queryAll(dbId, { filter: { property: 'Datum', date: { on_or_after: from } }, sorts: [{ property: 'Datum', direction: 'descending' }] });
      const out = {};
      for (const p of rows) {
        const P = p.properties || {};
        const d = (P.Datum && P.Datum.date && P.Datum.date.start || '').slice(0, 10);
        const rel = P.Gewohnheit && P.Gewohnheit.relation && P.Gewohnheit.relation[0];
        if (!d || !rel) continue;
        const key = rel.id.replace(/-/g, '') + '|' + d;
        const done = !!(P.Erledigt && P.Erledigt.checkbox);
        const ent = { id: p.id.replace(/-/g, ''), done,
          value: P.Wert && typeof P.Wert.number === 'number' ? P.Wert.number : undefined,
          note: txt(P.Notiz && P.Notiz.rich_text), steps: parseSteps(txt(P.Schritte && P.Schritte.rich_text)) };
        if (!out[key] || done) out[key] = ent;
      }
      return out;
    },
    createLog: (dbId, habit, date, entry) => req('POST', '/pages', {
      parent: { database_id: dbId },
      properties: {
        Eintrag: { title: rt(habit.name + ' ' + date) },
        Datum: { date: { start: date } },
        Gewohnheit: { relation: [{ id: habit.id }] },
        ...logProps(entry),
      },
    }).then(p => p.id.replace(/-/g, '')),
    setLog: (id, entry) => req('PATCH', `/pages/${id}`, { properties: logProps(entry) }),
  };
}
