// Minimal Notion API client. Runs inside the Android app, where CapacitorHttp
// routes fetch() natively, so there is no browser CORS restriction.
const API = 'https://api.notion.com/v1';
const VERSION = '2022-06-28';

export const HABIT_DB_TITLE = 'Gewohnheiten';
export const LOG_DB_TITLE = 'Habit-Log';
export const WEEKDAYS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
export const HINTS = ['Laut', 'Normal', 'Leise', 'Aus'];
const HINT_OPTIONS = [{ name: 'Laut', color: 'red' }, { name: 'Normal', color: 'blue' }, { name: 'Leise', color: 'gray' }, { name: 'Aus', color: 'default' }];

export class NotionError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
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
    };
  }
  let hasHint = true;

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
        },
      });
      return { habitDb: habit.id, logDb: log.id };
    },

    // Adds the "Hinweis" column to databases created before it existed.
    async ensureSchema(dbId) {
      try {
        const db = await req('GET', `/databases/${dbId}`);
        if (db.properties && db.properties.Hinweis) { hasHint = true; return; }
        await req('PATCH', `/databases/${dbId}`, { properties: { Hinweis: { select: { options: HINT_OPTIONS } } } });
        hasHint = true;
      } catch (e) { if (e.code === 'offline') throw e; hasHint = false; }
    },

    async habits(dbId) { return (await queryAll(dbId)).filter(p => !p.archived && !p.in_trash).map(parseHabit); },
    createHabit: (dbId, h) => req('POST', '/pages', { parent: { database_id: dbId }, properties: habitProps(h) }).then(parseHabit),
    updateHabit: (h) => req('PATCH', `/pages/${h.id}`, { properties: habitProps(h) }).then(parseHabit),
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
        if (!out[key] || done) out[key] = { id: p.id.replace(/-/g, ''), done };
      }
      return out;
    },
    createLog: (dbId, habit, date, done) => req('POST', '/pages', {
      parent: { database_id: dbId },
      properties: {
        Eintrag: { title: rt(habit.name + ' ' + date) },
        Datum: { date: { start: date } },
        Erledigt: { checkbox: done },
        Gewohnheit: { relation: [{ id: habit.id }] },
      },
    }).then(p => p.id.replace(/-/g, '')),
    setLog: (id, done) => req('PATCH', `/pages/${id}`, { properties: { Erledigt: { checkbox: done } } }),
  };
}
