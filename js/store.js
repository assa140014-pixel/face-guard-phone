// שמירת המידע על הטלפון עצמו (IndexedDB), מוצפן בסיסמת המנהל.
//
// חוקים שהקוד הזה שומר:
// - שמות, חתימות, נוסחי הסכמה, חתימות פנים, תמונות ויומן הפעולות נשמרים מוצפנים.
//   בלי הסיסמה אי אפשר לקרוא אותם – גם לא מי שמחזיק את הטלפון.
// - חתימת פנים נשמרת רק לאנשים שנרשמו וחתמו. לאדם לא מוכר נשמרת רק תמונת האירוע,
//   שנמחקת לבד בתום התקופה.
// - מחיקת אדם מוחקת את השם, החתימה, חתימות הפנים, האירועים והשאלות שלו.
// - שאלה "זה אותו אדם?" שומרת רק מספרים (אירוע, אדם, ציון) – בלי חתימת פנים.

const DB_NAME = 'faceguard';
const DB_VERSION = 1;
const PBKDF2_ROUNDS = 310000;
export const SOURCE = { ENROLL: 'enroll', CAMERA: 'camera', AUTO: 'auto', UPLOAD: 'upload' };
const AUTO_MAX = 20;
const MAX_OPEN_QUESTIONS = 5;
const enc = new TextEncoder();
const dec = new TextDecoder();

function req(r) {
  return new Promise((ok, fail) => { r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error); });
}

function openDb() {
  return new Promise((ok, fail) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore('meta');
      db.createObjectStore('persons', { keyPath: 'id', autoIncrement: true });
      db.createObjectStore('embeddings', { keyPath: 'id', autoIncrement: true }).createIndex('person', 'person_id');
      const ev = db.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
      ev.createIndex('ts', 'ts');
      ev.createIndex('person', 'person_id');
      const q = db.createObjectStore('questions', { keyPath: 'id', autoIncrement: true });
      q.createIndex('person', 'person_id');
      q.createIndex('event', 'event_id');
      db.createObjectStore('audit', { keyPath: 'id', autoIncrement: true });
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
    r.onblocked = () => fail(new Error('המערכת פתוחה בחלון אחר. צריך לסגור אותו'));
  });
}

const b64 = buf => {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer;

async function deriveKey(password, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: PBKDF2_ROUNDS, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export const nowIso = () => new Date().toISOString();

export class Store {
  constructor(db) {
    this.db = db;
    this.key = null;
    this.galleryVersion = 0;
  }

  static async open() {
    if (!('indexedDB' in self)) throw new Error('הדפדפן הזה לא מאפשר לשמור מידע');
    return new Store(await openDb());
  }

  // ---------- עזרים ----------
  tx(stores, mode = 'readonly') { return this.db.transaction(stores, mode); }
  async get(store, key) { return req(this.tx(store).objectStore(store).get(key)); }
  async all(store) { return req(this.tx(store).objectStore(store).getAll()); }
  async put(store, value, key) {
    const t = this.tx(store, 'readwrite');
    const id = await req(key === undefined ? t.objectStore(store).put(value) : t.objectStore(store).put(value, key));
    return id;
  }
  async byIndex(store, index, value) {
    return req(this.tx(store).objectStore(store).index(index).getAll(value));
  }
  async seal(bytes) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, bytes);
    return { iv, ct };
  }
  async open(box) {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv: box.iv }, this.key, box.ct);
  }
  sealText(s) { return this.seal(enc.encode(s)); }
  async openText(box) { return dec.decode(await this.open(box)); }
  sealJson(o) { return this.sealText(JSON.stringify(o)); }
  async openJson(box) { return JSON.parse(await this.openText(box)); }

  // ---------- סיסמת מנהל ----------
  async isSetUp() { return !!(await this.get('meta', 'auth')); }

  async setUp(password) {
    if (password.length < 8) throw new Error('הסיסמה צריכה להיות לפחות 8 תווים');
    if (await this.isSetUp()) throw new Error('כבר נקבעה סיסמה');
    const salt = crypto.getRandomValues(new Uint8Array(16));
    this.key = await deriveKey(password, salt);
    await this.put('meta', { salt, check: await this.sealText('faceguard-ok') }, 'auth');
    await this.audit('סיסמת מנהל נקבעה');
  }

  async unlock(password) {
    const auth = await this.get('meta', 'auth');
    if (!auth) throw new Error('עדיין לא נקבעה סיסמה');
    const key = await deriveKey(password, auth.salt);
    try {
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: auth.check.iv }, key, auth.check.ct);
    } catch {
      await new Promise(r => setTimeout(r, 1000));   // מאט ניחוש סיסמאות
      throw new Error('הסיסמה לא נכונה');
    }
    this.key = key;
    await this.audit('כניסה למערכת');
  }

  lock() { this.key = null; }

  async eraseAll() {
    const names = ['meta', 'persons', 'embeddings', 'events', 'questions', 'audit'];
    const t = this.tx(names, 'readwrite');
    for (const n of names) t.objectStore(n).clear();
    await new Promise((ok, fail) => { t.oncomplete = ok; t.onerror = () => fail(t.error); });
    this.key = null;
    this.galleryVersion++;
  }

  // ---------- הגדרות ----------
  async getSettings() {
    const box = await this.get('meta', 'settings');
    return box ? this.openJson(box) : {};
  }
  async saveSettings(values) {
    await this.put('meta', await this.sealJson(values), 'settings');
    await this.audit('הגדרות עודכנו');
  }

  // ---------- אנשים ----------
  // photo: תמונה קטנה אחת של הפנים (Blob), שמוצגת ליד השם. מוצפנת כמו כל השאר
  async addPerson({ name, signature, consent, identityChecked }, embeddings = [], learnLater = false, photo = null) {
    if (!signature) throw new Error('אי אפשר לרשום אדם בלי חתימה');
    if (!identityChecked) throw new Error('אי אפשר לרשום אדם בלי שוידאת את זהותו');
    if (!embeddings.length && !learnLater) throw new Error('אין חתימות פנים');
    const id = await this.put('persons', {
      approved_at: nowIso(),
      data: await this.sealJson({ name, signature, consent }),
      photo: photo ? await this.seal(await photo.arrayBuffer()) : null,
    });
    await this._addVectors(id, embeddings, SOURCE.ENROLL);
    this.galleryVersion++;
    await this.audit(embeddings.length ? 'רישום אדם' : 'רישום אדם – ממתין ללמידה מהמצלמה',
      `מספר רישום ${id}${embeddings.length ? `, ${embeddings.length} דגימות` : ''}`);
    return id;
  }

  async _addVectors(pid, vecs, source) {
    for (const v of vecs) {
      await this.put('embeddings', {
        person_id: pid, source, created: nowIso(),
        vec: await this.seal(new Float32Array(v).buffer),
      });
    }
  }

  async addEmbeddings(pid, vecs, source, actor = '') {
    if (!(await this.get('persons', pid))) return false;
    await this._addVectors(pid, vecs, source);
    if (source === SOURCE.AUTO) {   // שומרים רק את הדגימות האוטומטיות האחרונות
      const autos = (await this.byIndex('embeddings', 'person', pid)).filter(e => e.source === SOURCE.AUTO);
      const extra = autos.sort((a, b) => a.id - b.id).slice(0, Math.max(0, autos.length - AUTO_MAX));
      for (const e of extra) await req(this.tx('embeddings', 'readwrite').objectStore('embeddings').delete(e.id));
    }
    this.galleryVersion++;
    if (actor) await this.audit(source === SOURCE.UPLOAD ? 'הוספת תמונות מהגלריה או מסרטון' : 'לימוד פנים מתמונות המצלמה',
      `מספר רישום ${pid}, ${vecs.length} תמונות`);
    return true;
  }

  async setPhoto(pid, blob, onlyIfMissing = true) {
    const p = await this.get('persons', pid);
    if (!p || !blob || (onlyIfMissing && p.photo)) return false;
    await this.put('persons', { ...p, photo: await this.seal(await blob.arrayBuffer()) });
    return true;
  }

  async personPhoto(pid) {
    const p = await this.get('persons', pid);
    return p?.photo ? new Blob([await this.open(p.photo)], { type: 'image/jpeg' }) : null;
  }

  async person(pid) {
    const p = await this.get('persons', pid);
    if (!p) return null;
    const d = await this.openJson(p.data);
    const embs = await this.byIndex('embeddings', 'person', pid);
    const sources = {};
    for (const e of embs) sources[e.source] = (sources[e.source] || 0) + 1;
    return { id: pid, approved_at: p.approved_at, ...d, samples: embs.length, sources, hasPhoto: !!p.photo };
  }

  async listPersons() {
    const persons = await this.all('persons');
    const embs = await this.all('embeddings');
    const count = new Map();
    for (const e of embs) count.set(e.person_id, (count.get(e.person_id) || 0) + 1);
    const out = [];
    for (const p of persons) {
      const d = await this.openJson(p.data);
      out.push({ id: p.id, name: d.name, approved_at: p.approved_at, samples: count.get(p.id) || 0, hasPhoto: !!p.photo });
    }
    return out;
  }

  async embeddingsOf(pid) {
    const out = [];
    for (const e of await this.byIndex('embeddings', 'person', pid)) out.push(new Float32Array(await this.open(e.vec)));
    return out;
  }

  // מוחק את כל מה שנלמד על הפנים (והתמונה הקטנה). השם, ההסכמה והחתימה נשארים
  async resetFaces(pid) {
    const p = await this.get('persons', pid);
    if (!p) return false;
    const embs = await this.byIndex('embeddings', 'person', pid);
    const t = this.tx(['persons', 'embeddings'], 'readwrite');
    t.objectStore('persons').put({ ...p, photo: null });
    for (const e of embs) t.objectStore('embeddings').delete(e.id);
    await new Promise((ok, fail) => { t.oncomplete = ok; t.onerror = () => fail(t.error); });
    this.galleryVersion++;
    await this.audit('זיהוי הותחל מחדש', `מספר רישום ${pid}, נמחקו ${embs.length} דגימות`);
    return true;
  }

  async deletePerson(pid) {
    const embs = await this.byIndex('embeddings', 'person', pid);
    const evs = await this.byIndex('events', 'person', pid);
    const qs = await this.byIndex('questions', 'person', pid);
    const t = this.tx(['persons', 'embeddings', 'events', 'questions'], 'readwrite');
    t.objectStore('persons').delete(pid);
    for (const e of embs) t.objectStore('embeddings').delete(e.id);
    for (const e of evs) t.objectStore('events').delete(e.id);
    for (const q of qs) t.objectStore('questions').delete(q.id);
    await new Promise((ok, fail) => { t.oncomplete = ok; t.onerror = () => fail(t.error); });
    this.galleryVersion++;
    await this.audit('מחיקת אדם', `מספר רישום ${pid}`);   // בלי שם
  }

  // כל חתימות הפנים של הרשומים, מפוענחות לזיכרון בלבד
  async gallery() {
    const names = new Map();
    for (const p of await this.all('persons')) names.set(p.id, (await this.openJson(p.data)).name);
    const out = [];
    for (const e of await this.all('embeddings')) {
      if (!names.has(e.person_id)) continue;
      out.push({ pid: e.person_id, name: names.get(e.person_id), vec: new Float32Array(await this.open(e.vec)) });
    }
    return out;
  }

  // ---------- אירועים ----------
  // extra.card: מזהה של "אדם לא מוכר" מתמונה – כל אדם כזה מקבל דף משלו
  async addEvent(pid, score, jpegBlob, box, extra = {}) {
    return this.put('events', {
      ...extra, ts: nowIso(), person_id: pid ?? null, score, box,
      image: jpegBlob ? await this.seal(await jpegBlob.arrayBuffer()) : null,
    });
  }

  async listEvents(limit = 200) {
    const out = [];
    const t = this.tx('events');
    await new Promise((ok, fail) => {
      const c = t.objectStore('events').openCursor(null, 'prev');
      c.onsuccess = () => {
        const cur = c.result;
        if (!cur || out.length >= limit) return ok();
        const { image, ...rest } = cur.value;
        out.push({ ...rest, hasImage: !!image });
        cur.continue();
      };
      c.onerror = () => fail(c.error);
    });
    return out;
  }

  async getEvent(id) {
    const e = await this.get('events', id);
    if (!e) return null;
    const { image, ...rest } = e;
    return { ...rest, hasImage: !!image };
  }

  async eventImage(id) {
    const e = await this.get('events', id);
    return e?.image ? new Blob([await this.open(e.image)], { type: 'image/jpeg' }) : null;
  }

  async unknownFaces(days = 7, limit = 48) {
    const cutoff = new Date(Date.now() - days * 864e5).toISOString();
    return (await this.listEvents(1000))
      .filter(e => e.person_id === null && e.hasImage && e.box && e.ts >= cutoff).slice(0, limit);
  }

  // "לא מוכרים" מתמונות: אדם אחד לכל דף. רק תמונה חתוכה ומסגרת, בלי חתימת פנים
  async strangerCards() {
    const cards = new Map();
    for (const e of await this.listEvents(5000)) {
      if (e.person_id !== null || !e.card || !e.hasImage || !e.box) continue;
      if (!cards.has(e.card)) cards.set(e.card, { card: e.card, ids: [], ts: e.ts, first: e.ts, cover: e.id, maybe: null, notMaybe: [] });
      const c = cards.get(e.card);
      c.ids.push(e.id);
      c.first = e.ts;
      if (e.notMaybe != null && !c.notMaybe.includes(e.notMaybe)) c.notMaybe.push(e.notMaybe);
      if (e.maybe != null && c.maybe === null) c.maybe = e.maybe;   // ההצעה האחרונה
    }
    const out = [...cards.values()];   // החדש ביותר קודם
    for (const c of out) if (c.notMaybe.includes(c.maybe)) c.maybe = null;
    return out;
  }

  // "לא, זה לא הוא": מורידים את ההצעה וזוכרים לא להציע אותו שוב לאותו אדם
  async clearMaybe(ids, pid) {
    for (const id of ids) {
      const e = await this.get('events', id);
      if (e) await this.put('events', { ...e, maybe: null, notMaybe: pid });
    }
  }

  async assignEvents(ids, pid) {
    for (const id of ids) {
      const e = await this.get('events', id);
      if (e && e.person_id === null) await this.put('events', { ...e, person_id: pid, score: null });
    }
  }

  async deleteEvents(ids) {
    if (!ids.length) return 0;
    const t = this.tx(['events', 'questions'], 'readwrite');
    for (const id of ids) {
      t.objectStore('events').delete(id);
      const qr = t.objectStore('questions').index('event').getAllKeys(id);
      qr.onsuccess = () => qr.result.forEach(k => t.objectStore('questions').delete(k));
    }
    await new Promise((ok, fail) => { t.oncomplete = ok; t.onerror = () => fail(t.error); });
    await this.audit('מחיקת תמונות', `${ids.length} תמונות`);
    return ids.length;
  }

  async purgeOld(days) {
    const cutoff = new Date(Date.now() - days * 864e5).toISOString();
    const old = await req(this.tx('events').objectStore('events').index('ts').getAllKeys(IDBKeyRange.upperBound(cutoff, true)));
    if (!old.length) return 0;
    const t = this.tx(['events', 'questions'], 'readwrite');
    for (const id of old) {
      t.objectStore('events').delete(id);
      const qr = t.objectStore('questions').index('event').getAllKeys(id);
      qr.onsuccess = () => qr.result.forEach(k => t.objectStore('questions').delete(k));
    }
    await new Promise((ok, fail) => { t.oncomplete = ok; t.onerror = () => fail(t.error); });
    await this.audit('מחיקה אוטומטית של אירועים ישנים', `${old.length} אירועים`);
    return old.length;
  }

  // ---------- שאלות "זה אותו אדם?" ----------
  async addQuestion(eventId, pid, score) {
    const open = (await this.byIndex('questions', 'person', pid)).filter(q => q.status === 'open');
    if (open.length >= MAX_OPEN_QUESTIONS || !(await this.get('persons', pid))) return null;
    return this.put('questions', { ts: nowIso(), event_id: eventId, person_id: pid, score, status: 'open' });
  }

  async openQuestions() {
    const names = new Map((await this.listPersons()).map(p => [p.id, p.name]));
    return (await this.all('questions')).filter(q => q.status === 'open' && names.has(q.person_id))
      .map(q => ({ ...q, name: names.get(q.person_id) })).sort((a, b) => b.id - a.id);
  }

  async countOpenQuestions() {
    return (await this.all('questions')).filter(q => q.status === 'open').length;
  }

  async getQuestion(id) {
    const q = await this.get('questions', id);
    return q && q.status === 'open' ? q : null;
  }

  async closeQuestion(id, status) {
    const q = await this.get('questions', id);
    if (!q) return;
    await this.put('questions', { ...q, status, answered_at: nowIso() });
    if (status === 'yes') {   // שאר השאלות על אותו אירוע כבר לא רלוונטיות
      for (const o of await this.byIndex('questions', 'event', q.event_id)) {
        if (o.status === 'open') await this.put('questions', { ...o, status: 'closed' });
      }
    }
    const answer = { yes: 'כן', no: 'לא', skip: 'לא יודע/ת', error: 'כן (לא נלמד – תמונה לא מתאימה)' };
    await this.audit('תשובה לשאלה "זה אותו אדם?"', `מספר רישום ${q.person_id}: ${answer[status] || status}`);
  }

  // ---------- יומן פעולות ----------
  async audit(action, details = '') {
    await this.put('audit', { ts: nowIso(), data: await this.sealJson({ action, details }) });
  }

  async listAudit(limit = 300) {
    const rows = (await this.all('audit')).sort((a, b) => b.id - a.id).slice(0, limit);
    const out = [];
    for (const r of rows) out.push({ ts: r.ts, ...(await this.openJson(r.data)) });
    return out;
  }

  // ---------- גיבוי ----------
  // הגיבוי נשאר מוצפן באותה סיסמה. אירועים ותמונות לא נכללים (הם זמניים ממילא).
  async exportBackup() {
    const pack = v => {
      if (v instanceof ArrayBuffer) return { $b: b64(v) };
      if (ArrayBuffer.isView(v)) return { $b: b64(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)) };
      if (Array.isArray(v)) return v.map(pack);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pack(x)]));
      return v;
    };
    const out = { app: 'faceguard-phone', version: 1, created: nowIso() };
    out.auth = pack(await this.get('meta', 'auth'));
    out.settings = pack(await this.get('meta', 'settings') || null);
    for (const s of ['persons', 'embeddings', 'audit']) out[s] = pack(await this.all(s));
    await this.audit('נוצר קובץ גיבוי');
    return JSON.stringify(out);
  }

  static parseBackup(text) {
    const unpack = v => {
      if (Array.isArray(v)) return v.map(unpack);
      if (v && typeof v === 'object') {
        if ('$b' in v) return new Uint8Array(unb64(v.$b));
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)]));
      }
      return v;
    };
    const data = unpack(JSON.parse(text));
    if (data.app !== 'faceguard-phone' || !data.auth) throw new Error('זה לא קובץ גיבוי של שומר פנים');
    return data;
  }

  async importBackup(text, password) {
    const data = Store.parseBackup(text);
    const key = await deriveKey(password, data.auth.salt);
    try {
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.auth.check.iv }, key, data.auth.check.ct);
    } catch {
      throw new Error('הסיסמה לא מתאימה לקובץ הגיבוי');
    }
    await this.eraseAll();
    const t = this.tx(['meta', 'persons', 'embeddings', 'audit'], 'readwrite');
    t.objectStore('meta').put(data.auth, 'auth');
    if (data.settings) t.objectStore('meta').put(data.settings, 'settings');
    for (const s of ['persons', 'embeddings', 'audit']) for (const row of data[s] || []) t.objectStore(s).put(row);
    await new Promise((ok, fail) => { t.oncomplete = ok; t.onerror = () => fail(t.error); });
    this.key = key;
    this.galleryVersion++;
    await this.audit('שחזור מגיבוי');
  }
}
