// Storage that lives only on this phone. Same interface as the Notion client,
// so the rest of the app does not care where the data is.
import { Preferences } from '@capacitor/preferences';
import { asEntry } from './notion.js';

const KEY = 'localdb';
const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

export async function loadLocalDb() {
  try { const { value } = await Preferences.get({ key: KEY }); if (value) return JSON.parse(value); } catch (e) { }
  return { habits: [], logs: [], items: [] };
}
export async function saveLocalDb(db) { await Preferences.set({ key: KEY, value: JSON.stringify(db) }); }

export function makeLocalStore() {
  let db = null;
  const get = async () => (db = db || await loadLocalDb());
  const put = () => saveLocalDb(db);
  const clone = x => JSON.parse(JSON.stringify(x));

  return {
    local: true,
    async ensureSchema() { },
    async ensureListDb() { return 'local'; },

    async habits() { return clone((await get()).habits); },
    async createHabit(_db, h) { await get(); const n = { ...clone(h), id: newId() }; db.habits.push(n); await put(); return clone(n); },
    async updateHabit(h) { await get(); const i = db.habits.findIndex(x => x.id === h.id); if (i < 0) throw new Error('Nicht gefunden'); db.habits[i] = clone(h); await put(); return clone(h); },
    async deleteHabit(id) { await get(); db.habits = db.habits.filter(x => x.id !== id); db.logs = db.logs.filter(x => x.hid !== id); db.items = db.items.filter(x => x.aid !== id); await put(); },
    async setNext(id, next) { await get(); const h = db.habits.find(x => x.id === id); if (h) { h.next = next; await put(); } },

    async log(_db, from) {
      const out = {};
      for (const l of (await get()).logs) {
        if (l.date < from) continue;
        const key = l.hid + '|' + l.date;
        if (!out[key] || l.done) out[key] = { id: l.id, done: l.done, value: l.value, note: l.note || '', steps: l.steps || [] };
      }
      return out;
    },
    async createLog(_db, habit, date, entry) { await get(); const e = asEntry(entry); const id = newId(); db.logs.push({ id, hid: habit.id, date, done: !!e.done, value: e.value, note: e.note || '', steps: e.steps || [] }); await put(); return id; },
    async setLog(id, entry) { await get(); const e = asEntry(entry); const l = db.logs.find(x => x.id === id); if (l) { Object.assign(l, { done: !!e.done, value: e.value, note: e.note || '', steps: e.steps || [] }); await put(); } },

    async listItems() { return clone((await get()).items); },
    async createItem(_db, aid, text, keep) { await get(); const id = newId(); db.items.push({ id, aid, text, done: false, doneAt: '', keep: !!keep }); await put(); return id; },
    async setItem(id, done, doneAt) { await get(); const i = db.items.find(x => x.id === id); if (i) { i.done = done; i.doneAt = doneAt || ''; await put(); } },
    async removeItem(id) { await get(); db.items = db.items.filter(x => x.id !== id); await put(); },

    // shopping list + inbox (phone only)
    async ensureShopDb() { return 'local'; },
    async shop() { const d = await get(); return { items: clone(d.shop || []), stores: [] }; },
    async addShop(_db, name, store, note, art) { await get(); db.shop = db.shop || []; const id = newId(); db.shop.push({ id, name, store, bought: false, boughtAt: '', count: 0, note: note || '', art: art || '' }); await put(); return id; },
    async setShop(id, it) { await get(); const x = (db.shop || []).find(y => y.id === id); if (x) { Object.assign(x, { bought: !!it.bought, boughtAt: it.boughtAt || '', count: it.count || 0, store: it.store || x.store }); await put(); } },
    async removeShop(id) { await get(); db.shop = (db.shop || []).filter(x => x.id !== id); await put(); },
    async findInbox() { return { ideas: 'local', tasks: 'local' }; },
    async editShop(id, it) { await get(); const x = (db.shop || []).find(y => y.id === id); if (x) { Object.assign(x, { name: it.name, note: it.note || '', store: it.store || x.store, art: it.art || x.art || '' }); await put(); } },
    async capture(_db, kind, text, due) { await get(); db.inbox = db.inbox || []; db.inbox.push({ id: newId(), kind, text, due: due || '', at: new Date().toISOString() }); await put(); },
    async inbox() { return clone((await get()).inbox || []); },
    async removeInbox(id) { await get(); db.inbox = (db.inbox || []).filter(x => x.id !== id); await put(); },

    // whole database, for export and for moving to Notion
    async dump() { return clone(await get()); },
    async replace(data) { db = { habits: data.habits || [], logs: data.logs || [], items: data.items || [], shop: data.shop || [], inbox: data.inbox || [] }; await put(); },
  };
}
