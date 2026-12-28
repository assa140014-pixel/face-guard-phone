// שומר פנים – גרסת הטלפון. הכול רץ על הטלפון: מצלמה, זיהוי ושמירת המידע (מוצפן).
//
// גבולות שהקוד שומר (כמו בגרסת המחשב):
// - אין הרשמה בלי אישור זהות וחתימה. אי אפשר לצלם או ללמוד פנים לפני החתימה.
// - לאדם לא מוכר לא נשמרת חתימת פנים – רק תמונת אירוע, שנמחקת בתום התקופה.
// - כשהמערכת מתלבטת, האדם מסומן "לא מוכר", ונשאלת שאלה. רק "כן" שומר דוגמה.
// - המערכת רק מתריעה. היא לא פותחת דלתות ולא מחליטה על אף אחד.
import { FaceEngine, Gallery, dot, iou, normalize } from './face.js';
import { Store, SOURCE } from './store.js';

const $ = id => document.getElementById(id);
const DEFAULTS = {
  threshold: 0.363, interval: 1, retention: 30, cooldown: 60, autoLearn: true, ask: true,
  sound: true, alertKnown: false, facing: 'environment', cameraId: '', cameraLabel: '',
  org: '[שם העסק או המשפחה]', purpose: '[המטרה]', contact: '[שם וטלפון של האחראי]',
};
const UNKNOWN = 'unknown';
const UNKNOWN_EVENT_GAP = 10;
const UNSURE_MARGIN = 0.1, QUESTION_GAP = 600;
const AUTO = { minScore: 0.5, margin: 0.15, minFace: 60, gap: 600 };
const ENROLL = { min: 3, max: 10, samePerson: 0.45 };
const UPLOAD = { maxFiles: 30, videoFrames: 30, maxVideoSec: 60, minFace: 40, photoSide: 1920, videoSide: 1280, maxAsk: 6, clearLead: 0.1 };
const LEARN = { maxPick: 10, minFace: 40 };
const MAX_FRAME_W = 960;
const ADMIN = 'מנהל';

const S = {
  store: null, engine: null, settings: { ...DEFAULTS },
  gallery: new Gallery(), galleryVersion: -1,
  stream: null, guarding: false, timer: 0,
  last: { event: {}, alert: {}, learn: {}, question: {} }, lastPurge: 0,
  view: 'loading', personId: null, enroll: null, audio: null,
};
const frame = document.createElement('canvas');
const fctx = frame.getContext('2d', { willReadFrequently: true });

// ---------- עזרים כלליים ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = iso => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleString('he-IL', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};
const now = () => Date.now() / 1000;
const due = (map, key, t, gap) => map[key] === undefined || t - map[key] >= gap;

function toast(text, error = false) {
  const t = $('toast');
  t.textContent = text;
  t.className = 'toast' + (error ? ' error' : '');
  t.hidden = false;
  clearTimeout(toast.h);
  toast.h = setTimeout(() => { t.hidden = true; }, 4000);
}

function ask(text, ok = 'כן') {
  return new Promise(resolve => {
    $('dialogText').textContent = text;
    $('dialogOk').textContent = ok;
    $('dialog').hidden = false;
    const done = v => { $('dialog').hidden = true; resolve(v); };
    $('dialogOk').onclick = () => done(true);
    $('dialogCancel').onclick = () => done(false);
  });
}

function msg(el, text, ok) { el.textContent = text; el.className = 'msg ' + (ok ? 'ok' : 'error'); }

const blobUrls = new Set();
function blobUrl(blob) { const u = URL.createObjectURL(blob); blobUrls.add(u); return u; }
function freeBlobUrls() { for (const u of blobUrls) URL.revokeObjectURL(u); blobUrls.clear(); }

// ---------- ניווט ----------
const LOCKED_VIEWS = new Set(['loading', 'lock']);
async function go(view) {
  let box;
  if (view === 'restore') { box = 'restore'; view = 'lock'; }
  if (!LOCKED_VIEWS.has(view) && !S.store?.key) view = 'lock';
  if (view === 'lock' && (box || S.view !== 'lock')) await showLockBox(box);
  if (S.view === 'enroll' && view !== 'enroll') stopEnrollCamera();
  S.view = view;
  for (const s of document.querySelectorAll('.view')) s.hidden = s.id !== 'v-' + view;
  $('tabs').hidden = LOCKED_VIEWS.has(view);
  $('lockBtn').hidden = LOCKED_VIEWS.has(view);
  const tab = view === 'person' || view === 'stranger' ? 'people' : view;
  for (const b of $('tabs').querySelectorAll('button')) b.classList.toggle('on', b.dataset.go === tab);
  S.pickResolve?.('stop');   // יציאה מהמסך מבטלת שאלה פתוחה
  freeBlobUrls();
  window.scrollTo(0, 0);
  const render = { home: renderHome, people: renderPeople, person: renderPerson, stranger: renderStranger, questions: renderQuestions,
                   events: renderEvents, settings: renderSettings, enroll: startEnroll }[view];
  if (render) await render().catch(err => toast(String(err.message || err), true));
}

document.addEventListener('click', e => {
  const b = e.target.closest('[data-go]');
  if (b) { e.preventDefault(); go(b.dataset.go); }
});

// ---------- כניסה ----------
async function showLockBox(which) {
  const setUp = await S.store.isSetUp();
  which = which || (setUp ? 'unlock' : 'setup');
  $('setupBox').hidden = which !== 'setup';
  $('unlockBox').hidden = which !== 'unlock';
  $('restoreBox').hidden = which !== 'restore';
}

async function afterUnlock() {
  S.settings = { ...DEFAULTS, ...(await S.store.getSettings()) };
  S.galleryVersion = -1;
  await S.store.purgeOld(S.settings.retention);
  S.lastPurge = now();
  await go('home');
}

$('setupForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    if ($('pw1').value !== $('pw2').value) throw new Error('הסיסמאות לא זהות');
    await S.store.setUp($('pw1').value);
    $('pw1').value = $('pw2').value = '';
    toast('הסיסמה נקבעה. ברוך הבא');
    await afterUnlock();
  } catch (err) { toast(err.message, true); }
});

$('unlockForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await S.store.unlock($('pw').value);
    $('pw').value = '';
    await afterUnlock();
  } catch (err) { toast(err.message, true); }
});

$('forgotBtn').onclick = async () => {
  if (await ask('המידע מוצפן בסיסמה, ולכן אי אפשר לשחזר אותה. אפשר רק למחוק את כל המידע מהטלפון ולהתחיל מחדש (או לשחזר מקובץ גיבוי). למחוק הכול?', 'מחיקת הכול')) {
    await S.store.eraseAll();
    toast('כל המידע נמחק');
    await showLockBox();
  }
};

$('restoreForm').addEventListener('submit', async e => {
  e.preventDefault();
  const file = $('restoreFile').files[0];
  if (!file) return toast('צריך לבחור קובץ גיבוי', true);
  if (await S.store.isSetUp() && !(await ask('השחזור יחליף את כל המידע שכרגע בטלפון. להמשיך?', 'שחזור'))) return;
  try {
    stopGuard();
    await S.store.importBackup(await file.text(), $('restorePw').value);
    $('restorePw').value = '';
    toast('השחזור הצליח');
    await afterUnlock();
  } catch (err) { toast(err.message, true); }
});

$('restoreBack').onclick = () => go(S.store.key ? 'settings' : 'lock');

$('lockBtn').onclick = () => {
  stopGuard();
  S.resumeGuard = false;
  S.store.lock();
  S.gallery = new Gallery();
  go('lock');
};

// ---------- מצלמה ----------
async function startCamera(video) {
  if (!S.stream) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('אין גישה למצלמה בדפדפן הזה');
    try {
      S.stream = await openChosenCamera();
    } catch (err) {
      if (err.name === 'NotAllowedError') {
        throw new Error(window.claude
          ? 'אין הרשאה למצלמה. אם הדף נטען מחדש אחרי האישור – נכנסים שוב ולוחצים שוב. באפליקציית Claude המצלמה חסומה: צריך לפתוח את הקישור בדפדפן Chrome.'
          : 'אין הרשאה למצלמה. לוחצים על המנעול או על סמל ההגדרות ליד הכתובת למעלה, מאשרים "מצלמה", ומרעננים את הדף.');
      }
      if (err.name === 'NotFoundError') throw new Error('לא נמצאה מצלמה בטלפון הזה');
      throw err;
    }
  }
  video.srcObject = S.stream;
  await video.play().catch(() => {});
  hideFlipIfOneCamera();
  await new Promise(r => (video.videoWidth ? r() : video.addEventListener('loadedmetadata', r, { once: true })));
}

// מצלמה שנבחרה בהגדרות (למשל OBS Virtual Camera במחשב), ואם היא לא נמצאת – לפי השם, ואחרת אוטומטי
async function openChosenCamera() {
  const size = { width: { ideal: 1280 }, height: { ideal: 720 } };
  const open = video => navigator.mediaDevices.getUserMedia({ video: { ...video, ...size }, audio: false });
  const { cameraId, cameraLabel } = S.settings;
  if (cameraId) {
    try { return await open({ deviceId: { exact: cameraId } }); }
    catch (err) { if (err.name === 'NotAllowedError') throw err; }
    const cams = await listCameras();
    const same = cameraLabel && cams.find(c => c.label === cameraLabel);
    if (same) {
      try { return await open({ deviceId: { exact: same.deviceId } }); } catch { /* ממשיכים לאוטומטי */ }
    }
    toast(`המצלמה שנבחרה בהגדרות${cameraLabel ? ` (${cameraLabel})` : ''} לא נמצאה. משתמש במצלמה אחרת`, true);
  }
  return open({ facingMode: S.settings.facing });
}

async function listCameras() {
  try { return (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput'); }
  catch { return []; }
}

// במחשב יש בדרך כלל מצלמה אחת – אז אין טעם בכפתור "החלפת מצלמה"
async function hideFlipIfOneCamera() {
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    $('flipBtn').hidden = $('e3Flip').hidden = cams.length === 1;
  } catch { /* לא נתמך – משאירים את הכפתור */ }
}

function stopCamera() {
  S.stream?.getTracks().forEach(t => t.stop());
  S.stream = null;
  $('video').srcObject = null;
  $('video2').srcObject = null;
}

function grab(video) {
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h) return null;
  const scale = Math.min(1, MAX_FRAME_W / w);
  frame.width = Math.round(w * scale);
  frame.height = Math.round(h * scale);
  fctx.drawImage(video, 0, 0, frame.width, frame.height);
  return frame;
}

function cropFace(source, box, margin = 0.35, size = 160) {
  const [x, y, w, h] = box;
  const m = margin * Math.max(w, h);
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const side = Math.max(w, h) + 2 * m;
  c.getContext('2d').drawImage(source, x + w / 2 - side / 2, y + h / 2 - side / 2, side, side, 0, 0, size, size);
  return c;
}

const toJpeg = (canvas, q = 0.8) => new Promise(r => canvas.toBlob(r, 'image/jpeg', q));

// ---------- צפצוף ורטט ----------
function unlockAudio() {
  try {
    S.audio = S.audio || new (window.AudioContext || window.webkitAudioContext)();
    S.audio.resume?.();
  } catch { S.audio = null; }
}
function beep() {
  if (!S.settings.sound) return;
  try { navigator.vibrate?.([300, 150, 300]); } catch { /* לא נתמך */ }
  const a = S.audio;
  if (!a) return;
  for (const [t, f] of [[0, 880], [0.25, 660], [0.5, 880]]) {
    const o = a.createOscillator(), g = a.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0.2, a.currentTime + t);
    g.gain.exponentialRampToValueAtTime(0.001, a.currentTime + t + 0.2);
    o.connect(g).connect(a.destination);
    o.start(a.currentTime + t);
    o.stop(a.currentTime + t + 0.22);
  }
}

function banner(text, ok = false) {
  const b = $('alertBanner');
  b.textContent = text;
  b.className = 'alert' + (ok ? ' ok' : '');
  b.hidden = false;
  clearTimeout(banner.h);
  banner.h = setTimeout(() => { b.hidden = true; }, 6000);
}

// ---------- שמירה (לולאת הזיהוי) ----------
async function refreshGallery() {
  if (S.galleryVersion === S.store.galleryVersion) return;
  S.galleryVersion = S.store.galleryVersion;
  S.gallery = new Gallery(await S.store.gallery());
  for (const k of ['alert', 'event', 'learn', 'question']) {
    for (const key of Object.keys(S.last[k])) {
      const pid = +String(key).replace('maybe-', '');
      if (key !== UNKNOWN && !S.gallery.names.has(pid)) delete S.last[k][key];
    }
  }
}

function drawOverlay(results, w, h) {
  const c = $('overlay');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  const scale = Math.max(1, h / 480);
  ctx.lineWidth = 3 * scale;
  ctx.font = `700 ${Math.round(18 * scale)}px Heebo, Arial, sans-serif`;
  ctx.direction = 'rtl';
  for (const r of results) {
    const [x, y, bw, bh] = r.box;
    const color = r.pid !== null ? '#00a862' : '#e5484d';
    ctx.strokeStyle = color;
    ctx.strokeRect(x, y, bw, bh);
    const label = r.pid !== null ? `${r.name} ${r.score.toFixed(2)}` : 'לא מוכר';
    const tw = ctx.measureText(label).width + 12 * scale;
    const ty = Math.max(0, y - 26 * scale);
    ctx.fillStyle = color;
    ctx.fillRect(x + bw - tw, ty, tw, 26 * scale);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'right';
    ctx.fillText(label, x + bw - 6 * scale, ty + 19 * scale);
  }
}

// מעבד תמונה אחת. מחזיר את מה שזוהה
async function processFrame(source, t = now()) {
  const cfg = S.settings;
  await refreshGallery();
  const faces = await S.engine.detect(source);
  const results = [];
  const toLearn = [];
  for (const face of faces) {
    const vec = await S.engine.embed(source, face);
    const closest = S.gallery.closest(vec);
    const match = S.gallery.best(vec, cfg.threshold);
    const known = match.pid !== null;
    const unsure = !known && closest.pid !== null && closest.score >= cfg.threshold - UNSURE_MARGIN;
    results.push({ pid: match.pid, name: match.name, score: match.score, box: face.box, maybe: unsure ? closest.pid : null });
    if (known && cfg.autoLearn && match.score >= AUTO.minScore && Math.min(face.box[2], face.box[3]) >= AUTO.minFace
        && due(S.last.learn, match.pid, t, AUTO.gap)
        && match.score - S.gallery.runnerUp(vec, match.pid) >= AUTO.margin) {
      toLearn.push([match.pid, vec]);
    }
  }
  for (const [pid, vec] of toLearn) {
    S.last.learn[pid] = t;
    await S.store.addEmbeddings(pid, [vec], SOURCE.AUTO);
  }
  let clean = null;   // תמונת האירוע נשמרת בלי סימונים
  // פנים שהמערכת מתלבטת לגביהן נרשמות ראשונות, כדי שתהיה עליהן שאלה
  for (const r of [...results].sort((a, b) => (a.maybe === null) - (b.maybe === null))) {
    const key = r.pid ?? (r.maybe !== null ? 'maybe-' + r.maybe : UNKNOWN);
    const gap = r.pid === null ? Math.min(UNKNOWN_EVENT_GAP, cfg.cooldown) : cfg.cooldown;
    if (!due(S.last.event, key, t, gap)) continue;
    S.last.event[key] = t;
    clean = clean || await toJpeg(source);
    const eventId = await S.store.addEvent(r.pid, r.score, clean, r.box);
    if (r.maybe !== null && cfg.ask && due(S.last.question, r.maybe, t, QUESTION_GAP)) {
      if (await S.store.addQuestion(eventId, r.maybe, r.score)) S.last.question[r.maybe] = t;
    }
    if (!due(S.last.alert, key, t, cfg.cooldown)) continue;
    S.last.alert[key] = t;
    if (r.pid === null) { banner('⚠️ אדם לא מוכר'); beep(); }
    else if (cfg.alertKnown) banner(`✅ זוהה: ${r.name}`, true);
  }
  return results;
}

async function guardLoop() {
  if (!S.guarding) return;
  const started = performance.now();
  try {
    if (now() - S.lastPurge > 3600) { S.lastPurge = now(); await S.store.purgeOld(S.settings.retention); }
    const src = grab($('video'));
    if (src) {
      const results = await processFrame(src);
      drawOverlay(results, src.width, src.height);
      if (S.view === 'home') renderHomeLive();
    }
  } catch (err) {
    console.error(err);
    $('camMsg').className = 'msg error';
    $('camMsg').textContent = 'שגיאה בזיהוי – ממשיך לנסות';
  }
  const wait = Math.max(50, S.settings.interval * 1000 - (performance.now() - started));
  S.timer = setTimeout(guardLoop, wait);
}

async function startGuard() {
  unlockAudio();
  $('camMsg').textContent = '';
  try {
    await startCamera($('video'));
  } catch (err) {
    msg($('camMsg'), err.message, false);
    return;
  }
  S.guarding = true;
  $('stageEmpty').hidden = true;
  S.stream.getVideoTracks()[0]?.addEventListener('ended', () => {
    if (S.guarding) { stopGuard(); msg($('camMsg'), 'המצלמה נותקה. לוחצים שוב "התחלת שמירה"', false); }
  });
  updateGuardUi();
  guardLoop();
}

function stopGuard() {
  S.guarding = false;
  clearTimeout(S.timer);
  if (S.view !== 'enroll') stopCamera();
  const c = $('overlay');
  c.getContext('2d').clearRect(0, 0, c.width, c.height);
  $('stageEmpty').hidden = false;
  updateGuardUi();
  if (S.view === 'home' && S.store?.key) renderHomeLive(true);
}

function updateGuardUi() {
  $('guardBtn').textContent = S.guarding ? 'עצירת שמירה' : 'התחלת שמירה';
  $('guardBtn').classList.toggle('stop', S.guarding);
  $('guardPill').hidden = !S.guarding;
  $('flipBtn').textContent = 'מצלמה: ' + (S.settings.facing === 'user' ? 'קדמית' : 'אחורית');
}

$('guardBtn').onclick = () => { S.resumeGuard = false; return S.guarding ? stopGuard() : startGuard(); };
$('flipBtn').onclick = async () => {
  S.settings.facing = S.settings.facing === 'user' ? 'environment' : 'user';
  S.settings.cameraId = '';   // החלפה ידנית מבטלת מצלמה שנבחרה בהגדרות
  S.settings.cameraLabel = '';
  await S.store.saveSettings(S.settings);
  const was = S.guarding;
  stopGuard();
  if (was) await startGuard();
  updateGuardUi();
};

document.addEventListener('visibilitychange', async () => {
  if (document.hidden && S.guarding) {
    // דפדפנים עוצרים את המצלמה כשהמסך כבוי, כשהחלון ממוזער או כשעוברים לאפליקציה אחרת
    stopGuard();
    S.resumeGuard = true;
    msg($('camMsg'), 'השמירה נעצרה כי המסך כבה או שהחלון הוסתר. היא תחזור לבד כשהמסך יחזור', false);
  } else if (!document.hidden && S.resumeGuard) {
    S.resumeGuard = false;
    if (!S.store?.key || S.guarding) return;
    await startGuard();
    if (S.guarding) msg($('camMsg'), 'השמירה חזרה לפעול', true);
  }
});

// ---------- מסך ראשי ----------
// אירועים מקובצים: כרטיס אחד לכל אדם (וכרטיס אחד לכל הלא מוכרים). לחיצה פותחת את כל התמונות שלו
const openCards = new Set();
const shortTs = iso => {
  const d = new Date(iso), t = d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? t : `${d.getDate()}.${d.getMonth() + 1} ${t}`;
};
const times = n => (n === 1 ? 'פעם אחת' : `${n} פעמים`);
const MAX_THUMBS_PER_CARD = 60;

async function personCards(events, maxCards = Infinity) {
  if (!events.length) return '<p class="muted">אין עדיין אירועים.</p>';
  const groups = new Map();   // לפי הסדר: מי שנראה לאחרונה ראשון
  for (const e of events) {
    const key = e.person_id === null ? 'unknown' : String(e.person_id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const cards = [];
  for (const [key, evs] of [...groups].slice(0, maxCards)) {
    const last = evs[0];
    const pid = last.person_id;
    const name = pid === null ? 'לא מוכרים' : (S.gallery.names.get(pid) || await personName(pid));
    const cover = evs.find(e => e.hasImage && e.box);
    const shown = evs.slice(0, MAX_THUMBS_PER_CARD);
    cards.push(`<details class="card" data-key="${key}"${openCards.has(key) ? ' open' : ''}>
      <summary class="item"><img ${cover ? `data-thumb="${cover.id}"` : ''} alt="">
        <div class="grow"><div class="${pid === null ? 'bad' : 'who'}">${esc(name)}</div>
          <div class="muted">${times(evs.length)} · לאחרונה ${esc(fmt(last.ts))}</div></div>
        <span class="chev" aria-hidden="true">›</span></summary>
      <div class="more">
        <div class="shots">${shown.map(e => `<button type="button" class="shot" ${e.hasImage ? `data-view-event="${e.id}"` : 'disabled'}>
          <img ${e.hasImage && e.box ? `data-thumb="${e.id}"` : ''} alt=""><span>${esc(shortTs(e.ts))}${e.score != null ? ' · ' + e.score.toFixed(2) : ''}</span></button>`).join('')}</div>
        ${evs.length > shown.length ? `<p class="muted">ועוד ${evs.length - shown.length} ישנים יותר.</p>` : ''}
        <div class="row">${pid !== null ? `<button type="button" class="ghost" data-person="${pid}">לדף של ${esc(name)}</button>` : ''}
          <button type="button" class="danger" data-del-key="${key}">מחיקת התמונות</button></div>
      </div></details>`);
  }
  return `<div class="list">${cards.join('')}</div>`;
}

// פתיחה של כרטיס טוענת את התמונות שבו, וזוכרת שהוא פתוח גם אחרי רענון
for (const id of ['recentEvents', 'eventList']) {
  $(id).addEventListener('toggle', e => {
    const d = e.target;
    if (!d.matches?.('details[data-key]')) return;
    if (d.open) { openCards.add(d.dataset.key); loadThumbs(d); } else openCards.delete(d.dataset.key);
  }, true);
}

// התמונות הקטנות נטענות אחרי שהרשימה כבר מוצגת
async function loadThumbs(container) {
  const view = S.view;
  for (const img of container.querySelectorAll('img[data-thumb]')) {
    if (S.view !== view || !img.isConnected) return;
    if (img.closest('details:not([open]) .more')) continue;
    const id = +img.dataset.thumb;
    img.removeAttribute('data-thumb');
    try {
      const ev = await S.store.getEvent(id);
      const blob = await S.store.eventImage(id);
      if (!ev?.box || !blob) continue;
      const bmp = await createImageBitmap(blob);
      const url = blobUrl(await toJpeg(cropFace(bmp, ev.box, 0.35, 128), 0.85));
      bmp.close?.();
      if (img.isConnected) img.src = url; else { URL.revokeObjectURL(url); blobUrls.delete(url); }
    } catch (err) { console.warn(err); }
  }
}

const nameCache = new Map();
async function personName(pid) {
  if (!nameCache.has(pid)) nameCache.set(pid, (await S.store.person(pid))?.name || `#${pid}`);
  return nameCache.get(pid);
}

async function renderHome() {
  await refreshGallery();
  updateGuardUi();
  if (S.guarding && $('video').srcObject !== S.stream) await startCamera($('video'));
  await renderHomeLive(true);
}

let liveBusy = false, liveAt = 0, liveAgain = false;
async function renderHomeLive(force = false) {
  if (liveBusy) { if (force) liveAgain = true; return; }
  if (!force && Date.now() - liveAt < 5000) return;
  liveBusy = true;
  liveAt = Date.now();
  try {
    const persons = await S.store.listPersons();
    const q = await S.store.countOpenQuestions();
    updateQuestionBadge(q);
    const items = [
      `<li>מצב: <b>${S.guarding ? 'שומר עכשיו' : 'כבוי'}</b></li>`,
      `<li>אנשים רשומים: <b>${persons.length}</b></li>`,
    ];
    if (q) items.push(`<li class="warn">יש ${q} שאלות "זה אותו אדם?" – <button class="link" data-go="questions">לענות</button></li>`);
    for (const p of persons.filter(p => !p.samples)) {
      items.push(`<li class="warn">${esc(p.name)} ממתין/ה ללמידה – <button class="link" data-person="${p.id}">לסמן את התמונות</button></li>`);
    }
    $('statusList').innerHTML = items.join('');
    const html = await personCards(await S.store.listEvents(500), 5);
    const old = [...$('recentEvents').querySelectorAll('img[src^="blob:"]')].map(i => i.src);
    $('recentEvents').innerHTML = html;
    old.forEach(u => { URL.revokeObjectURL(u); blobUrls.delete(u); });
    await loadThumbs($('recentEvents'));
  } finally {
    liveBusy = false;
    if (liveAgain) { liveAgain = false; renderHomeLive(true); }
  }
}

function updateQuestionBadge(n) {
  $('qCount').textContent = n;
  $('qCount').hidden = !n;
}

document.addEventListener('click', e => {
  const p = e.target.closest('[data-person]');
  if (p) { S.personId = +p.dataset.person; go('person'); }
  const st = e.target.closest('[data-card]');
  if (st) { S.cardId = st.dataset.card; go('stranger'); }
  const v = e.target.closest('[data-view-event]');
  if (v) viewEvent(+v.dataset.viewEvent);
  const d = e.target.closest('[data-del-key]');
  if (d) deleteCard(d.dataset.delKey);
});

const eventKey = e => (e.person_id === null ? 'unknown' : String(e.person_id));

async function refreshAfterDelete() {
  updateQuestionBadge(await S.store.countOpenQuestions());
  if (S.view === 'events') await renderEvents();
  else if (S.view === 'home') await renderHomeLive(true);
}

async function deleteShots(ids, text) {
  if (!ids.length) return toast('אין תמונות למחיקה', true);
  if (!(await ask(text, 'מחיקה'))) return;
  await S.store.deleteEvents(ids);
  toast(ids.length === 1 ? 'התמונה נמחקה' : `${ids.length} תמונות נמחקו`);
  await refreshAfterDelete();
}

async function deleteCard(key) {
  const ids = (await S.store.listEvents(1e6)).filter(e => eventKey(e) === key).map(e => e.id);
  const name = key === 'unknown' ? 'הלא מוכרים' : await personName(+key);
  await deleteShots(ids, `למחוק את כל ${ids.length} התמונות של ${name} מהיומן? אי אפשר לבטל את זה.`);
}

$('deleteAllShots').onclick = async () => {
  const ids = (await S.store.listEvents(1e6)).map(e => e.id);
  await deleteShots(ids, `למחוק את כל ${ids.length} התמונות שנשמרו ביומן? האנשים הרשומים וחתימות הפנים שלהם נשארים. אי אפשר לבטל את זה.`);
};

$('viewerDelete').onclick = async () => {
  const id = S.viewing;
  $('viewer').hidden = true;
  if (id) await deleteShots([id], 'למחוק את התמונה הזאת? אי אפשר לבטל את זה.');
};

async function viewEvent(id) {
  const ev = await S.store.getEvent(id);
  const blob = await S.store.eventImage(id);
  if (!ev || !blob) return;
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(bmp, 0, 0);
  if (ev.box) {
    ctx.lineWidth = Math.max(3, c.height / 160);
    ctx.strokeStyle = ev.person_id !== null ? '#00a862' : '#e5484d';
    ctx.strokeRect(...ev.box);
  }
  S.viewing = id;
  $('viewerImg').src = blobUrl(await toJpeg(c, 0.85));
  $('viewer').hidden = false;
}
$('viewerClose').onclick = () => { $('viewer').hidden = true; };

// ---------- הרשמה ----------
function consentText(name) {
  const s = S.settings;
  return `אני, ${name}, מסכים/ה ש${s.org} ישמור נתוני זיהוי של הפנים שלי לצורך ${s.purpose} בלבד.\n`
    + 'הוסבר לי מי רואה את המידע ושהוא יישמר עד שאבקש למחוק אותו או עד שהשימוש במערכת יסתיים.\n'
    + 'ההסכמה היא מרצוני החופשי, ואפשר לבטל אותה בכל עת ולבקש למחוק את המידע.\n'
    + `לבקשות מחיקה: ${s.contact}`;
}

function enrollStep(n) {
  for (let i = 1; i <= 4; i++) $('e' + i).hidden = i !== n;
  [...$('enrollSteps').children].forEach((li, i) => { li.className = i + 1 < n ? 'done' : i + 1 === n ? 'on' : ''; });
  document.querySelectorAll('.eNameOut').forEach(el => { el.textContent = S.enroll?.name || ''; });
}

async function startEnroll() {
  if (S.enroll && S.enroll.step > 1) return enrollStep(S.enroll.step);
  S.enroll = { step: 1, name: '', signature: null, consent: '', vecs: [], thumb: null, card: S.enrollCard || null };
  S.enrollCard = null;
  $('eName').value = '';
  $('eIdentity').checked = false;
  $('e1From').hidden = !S.enroll.card;
  if (S.enroll.card) {
    const card = (await S.store.strangerCards()).find(c => c.card === S.enroll.card);
    const face = card && await eventFace(card.cover);
    if (face) $('e1FromImg').src = face.toDataURL('image/jpeg', 0.85);
    else { S.enroll.card = null; $('e1From').hidden = true; }
  }
  enrollStep(1);
}

// מספר התמונות המינימלי: מאדם מתמונה מספיקה אחת (אפשר להוסיף עוד, והמערכת גם לומדת מהמצלמה)
const enrollMin = p => (p?.card ? 1 : ENROLL.min);

// אחרי החתימה: קולטים את הפנים של האדם מהתמונות שלו ברשימת "לא מוכרים"
async function enrollFromCard(p) {
  const card = (await S.store.strangerCards()).find(c => c.card === p.card);
  if (!card) { p.card = null; updateEnrollCount(); return msg($('e3Msg'), 'התמונות של האדם הזה כבר נמחקו. אפשר להוסיף תמונות אחרות', false); }
  $('e3Busy').hidden = false;
  $('e3Busy').textContent = 'קולט את הפנים מהתמונה…';
  const vecs = [], ids = [];
  try {
    for (const id of card.ids.slice(0, ENROLL.max)) {
      try { vecs.push(await embedEvent(id)); ids.push(id); }
      catch (err) { if (!(err instanceof LearnError)) throw err; }
    }
  } finally { $('e3Busy').hidden = true; }
  if (S.enroll !== p) return;
  p.vecs.push(...vecs);
  p.cardIds = card.ids;
  if (!p.thumb) p.thumb = (await eventFace(ids[0] ?? card.cover))?.toDataURL('image/jpeg', 0.85) || null;
  if (!vecs.length) p.card = null;   // לא הצליח – צריך תמונות רגילות
  updateEnrollCount();
  msg($('e3Msg'), vecs.length
    ? `${taken(vecs.length)} מהתמונה. אפשר להמשיך לאישור. עוד תמונות (גלריה או צילום) ישפרו את הזיהוי.`
    : 'לא הצלחתי לקלוט את הפנים מהתמונה. צריך להוסיף תמונות אחרות.', vecs.length > 0);
}

$('e1Form').addEventListener('submit', e => {
  e.preventDefault();
  const name = $('eName').value.trim();
  if (!name) return toast('צריך להקליד שם', true);
  if (!$('eIdentity').checked) return toast('צריך לאשר שוידאת את זהות האדם', true);
  Object.assign(S.enroll, { name, step: 2 });
  $('e2Name').textContent = name;
  $('consentText').textContent = consentText(name);
  $('eRead').checked = false;
  clearPad();
  enrollStep(2);
});

// משטח החתימה
const pad = $('pad'), pctx = pad.getContext('2d');
let drawing = false;
function clearPad() {
  pctx.fillStyle = '#fff';
  pctx.fillRect(0, 0, pad.width, pad.height);
  pctx.lineWidth = 3; pctx.lineCap = 'round'; pctx.strokeStyle = '#111';
}
const padPos = e => { const r = pad.getBoundingClientRect(); return [(e.clientX - r.left) * pad.width / r.width, (e.clientY - r.top) * pad.height / r.height]; };
pad.addEventListener('pointerdown', e => { drawing = true; pad.setPointerCapture(e.pointerId); const [x, y] = padPos(e); pctx.beginPath(); pctx.moveTo(x, y); });
pad.addEventListener('pointermove', e => { if (!drawing) return; const [x, y] = padPos(e); pctx.lineTo(x, y); pctx.stroke(); });
['pointerup', 'pointercancel'].forEach(t => pad.addEventListener(t, () => { drawing = false; }));
$('padClear').onclick = clearPad;

function signatureIsDrawn() {
  const d = pctx.getImageData(0, 0, pad.width, pad.height).data;
  let ink = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] < 128) ink++;
  return ink > 150;
}

$('e2Next').onclick = () => {
  if (!$('eRead').checked) return toast('צריך לסמן שההסבר נקרא', true);
  if (!signatureIsDrawn()) return toast('החתימה ריקה. צריך לחתום בתוך המסגרת', true);
  Object.assign(S.enroll, { signature: pad.toDataURL('image/png'), consent: $('consentText').textContent, step: 3 });
  $('e3Cam').hidden = true;
  $('e3Msg').textContent = '';
  updateEnrollCount();
  enrollStep(3);
  if (S.enroll.card) enrollFromCard(S.enroll).catch(err => { console.error(err); toast('משהו השתבש בקליטת הפנים מהתמונה', true); });
};

$('e3Later').onclick = async () => {
  const p = S.enroll;
  if (!p?.signature) return toast('קודם חותמים על ההסכמה', true);
  const id = await S.store.addPerson({ name: p.name, signature: p.signature, consent: p.consent, identityChecked: true }, [], true);
  S.enroll = null;
  toast(`${p.name} נרשם/ה. כשיעבור/תעבור מול המצלמה, מסמנים כאן את התמונות שלו/ה`);
  S.personId = id;
  go('person');
};

$('e3Manual').onclick = async () => {
  if (!S.enroll?.signature) return toast('קודם חותמים על ההסכמה', true);
  $('e3Cam').hidden = false;
  try { await startCamera($('video2')); } catch (err) { msg($('e3Msg'), err.message, false); }
};
$('e3Flip').onclick = async () => {
  S.settings.facing = S.settings.facing === 'user' ? 'environment' : 'user';
  const was = S.guarding;
  if (was) stopGuard();
  stopCamera();
  try { await startCamera($('video2')); } catch (err) { msg($('e3Msg'), err.message, false); }
  if (was) startGuard();
};

$('e3Snap').onclick = async () => {
  if (!enrollUpload.ready()) return;
  const src = grab($('video2'));
  if (!src) return msg($('e3Msg'), 'המצלמה עוד לא מוכנה', false);
  const copy = document.createElement('canvas');   // עותק, כדי שהשמירה לא תדרוס את התמונה באמצע
  copy.width = src.width; copy.height = src.height;
  copy.getContext('2d').drawImage(src, 0, 0);
  try { await enrollUpload.run('snap', [copy]); }
  catch (err) { console.error(err); toast('משהו השתבש. אפשר לנסות שוב', true); }
};

function updateEnrollCount() {
  const n = S.enroll?.vecs.length || 0;
  $('e3Count').textContent = n;
  $('e3Need').textContent = S.enroll?.card ? `מספיקה אחת, עד ${ENROLL.max}` : `צריך לפחות ${ENROLL.min}, עד ${ENROLL.max}`;
  $('e3Next').hidden = n < enrollMin(S.enroll);
}

$('e3Next').onclick = async () => {
  const p = S.enroll;
  if (!p || p.vecs.length < enrollMin(p)) return toast(`צריך לפחות ${enrollMin(p)} תמונות טובות`, true);
  stopEnrollCamera();
  await refreshGallery();
  const mean = normalize(p.vecs.reduce((acc, v) => acc.map((x, i) => x + v[i]), new Float32Array(128)));
  p.dup = S.gallery.best(mean, S.settings.threshold);
  p.step = 4;
  $('e4Thumb').src = p.thumb;
  $('e4Info').textContent = `${p.vecs.length} תמונות נקלטו. החתימה התקבלה.`;
  $('e4Dup').hidden = p.dup.pid === null;
  $('e4NotDupLabel').hidden = p.dup.pid === null;
  if (p.dup.pid !== null) $('e4Dup').textContent = `שימו לב: הפנים דומות מאוד לאדם שכבר רשום – ${p.dup.name} (#${p.dup.pid}), ציון ${p.dup.score.toFixed(2)}.`;
  $('e4Confirm').checked = $('e4NotDup').checked = false;
  enrollStep(4);
};

$('e4Save').onclick = async () => {
  const p = S.enroll;
  if (!p) return;
  if (!$('e4Confirm').checked) return toast('צריך לסמן שהשם והתמונה שייכים לאותו אדם', true);
  if (p.dup.pid !== null && !$('e4NotDup').checked) return toast('הפנים דומות לאדם שכבר רשום. צריך לאשר שזה אדם אחר', true);
  const id = await S.store.addPerson({ name: p.name, signature: p.signature, consent: p.consent, identityChecked: true }, p.vecs);
  if (p.dup.pid !== null) await S.store.audit('אישור רישום למרות דמיון', `מספר רישום ${id} דומה למספר ${p.dup.pid}`);
  if (p.cardIds?.length) {   // התמונות שלו מ"לא מוכרים" עוברות אליו
    await S.store.assignEvents(p.cardIds, id);
    await S.store.audit('רישום אדם מתמונה', `מספר רישום ${id}`);
  }
  S.enroll = null;
  toast(`${p.name} נרשם/ה. מספר רישום ${id}. התמונות עצמן לא נשמרו`);
  go('people');
};

function stopEnrollCamera() {
  $('video2').srcObject = null;
  if (!S.guarding) stopCamera();
  else if ($('video').srcObject !== S.stream) $('video').srcObject = S.stream;
}

$('enrollCancel').onclick = () => {
  S.enroll = null;
  stopEnrollCamera();
  toast('ההרשמה בוטלה ושום דבר לא נשמר');
  go('people');
};

// ---------- תמונות מהגלריה וסרטונים ----------
// התמונות והסרטון נקראים רק בזיכרון של הטלפון. נשמרות רק חתימות הפנים (מספרים).
// תמונה עם כמה אנשים: אם ברור מי האדם (דומה לתמונות האחרות שלו) – נבחר לבד.
// אם לא ברור – שואלים אותך מי זה. אנשים שכבר רשומים בשם אחר לא נלמדים אף פעם.
const taken = n => (n === 1 ? 'נקלטה תמונה אחת' : `נקלטו ${n} תמונות`);
const meanVec = vecs => normalize(vecs.reduce((acc, v) => acc.map((x, i) => x + v[i]), new Float32Array(128)));

function fitCanvas(src, w, h, maxSide, canvas = document.createElement('canvas')) {
  const s = Math.min(1, maxSide / Math.max(w, h));
  canvas.width = Math.round(w * s);
  canvas.height = Math.round(h * s);
  canvas.getContext('2d').drawImage(src, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function* imageCanvases(files, stats) {
  for (const file of files.slice(0, UPLOAD.maxFiles)) {
    if (file instanceof HTMLCanvasElement) { yield file; continue; }
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const c = fitCanvas(bmp, bmp.width, bmp.height, UPLOAD.photoSide);
      bmp.close?.();
      yield c;
    } catch { stats.unreadable++; }
  }
  stats.skipped = Math.max(0, files.length - UPLOAD.maxFiles);
}

function waitFor(el, event, ms = 8000) {
  return new Promise((ok, fail) => {
    const t = setTimeout(() => fail(new Error('timeout')), ms);
    el.addEventListener(event, () => { clearTimeout(t); ok(); }, { once: true });
    el.addEventListener('error', () => { clearTimeout(t); fail(new Error('error')); }, { once: true });
  });
}

async function* videoCanvases(file, stats) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  const c = document.createElement('canvas');
  try {
    const loaded = waitFor(v, 'loadeddata');
    v.src = url;
    try { await loaded; } catch { stats.badVideo = true; return; }
    let d = v.duration;
    if (!isFinite(d)) {   // סרטונים מסוימים לא אומרים מראש כמה זמן הם
      const s = waitFor(v, 'seeked');
      v.currentTime = 1e7;
      await s.catch(() => {});
      d = isFinite(v.duration) ? v.duration : v.currentTime;
    }
    d = Math.min(d || 0, UPLOAD.maxVideoSec);
    const n = Math.max(1, Math.min(UPLOAD.videoFrames, Math.floor(d / 0.3)));
    for (let i = 0; i < n; i++) {
      const s = waitFor(v, 'seeked', 5000);
      v.currentTime = (i + 0.5) * d / n;
      try { await s; } catch { continue; }
      if (!v.videoWidth) { stats.badVideo = true; return; }
      yield fitCanvas(v, v.videoWidth, v.videoHeight, UPLOAD.videoSide, c);
    }
  } finally {
    v.removeAttribute('src'); v.load();
    URL.revokeObjectURL(url);
  }
}

// עובר על התמונות. תמונה עם אדם אחד -> single. תמונה עם כמה אנשים -> group
async function collectFaces(canvases, stats, minFace, onProgress, keepImages) {
  const singles = [], groups = [];
  let i = 0;
  for await (const c of canvases) {
    onProgress?.(++i);
    const faces = await S.engine.detect(c);
    if (!faces.length) { stats.noFace++; continue; }
    const big = faces.filter(f => Math.min(f.box[2], f.box[3]) >= minFace);
    if (!big.length) { stats.small++; continue; }
    const items = [];
    for (const f of big) {
      items.push({ vec: await S.engine.embed(c, f), box: f.box, thumb: cropFace(c, f.box).toDataURL('image/jpeg', 0.85) });
    }
    if (items.length > 1 && keepImages) items.canvas = c;   // בשביל "לא מוכרים" מתמונה קבוצתית
    (items.length === 1 ? singles : groups).push(items.length === 1 ? items[0] : items);
  }
  return { singles, groups };
}

function medoid(items) {
  let best = -1, anchor = null;
  for (const a of items) {
    const near = items.filter(b => dot(a.vec, b.vec) >= ENROLL.samePerson).length;
    if (near > best) { best = near; anchor = a.vec; }
  }
  return anchor;
}

// בתמונה קבוצתית: מי מהפרצופים הוא בבירור האדם? (-1 = לא ברור)
function clearPick(group, anchor) {
  const scores = group.map(f => dot(f.vec, anchor));
  const order = scores.map((x, i) => i).sort((a, b) => scores[b] - scores[a]);
  const [b1, b2] = order;
  return scores[b1] >= ENROLL.samePerson && scores[b1] - (scores[b2] ?? -1) >= UPLOAD.clearLead ? b1 : -1;
}

// שואל "מי זה?" על תמונה קבוצתית. מחזיר את מספר הפרצוף, -1 (אף אחד) או 'stop'
function askWhichFace(box, name, group, left) {
  return new Promise(resolve => {
    box.innerHTML = `<p><b>יש כמה אנשים בתמונה. מי מהם ${esc(name)}?</b> לוחצים על הפנים שלו/ה.</p>
      <div class="faces">${group.map((f, i) => `<button type="button" class="face-btn" data-i="${i}"><img src="${f.thumb}" alt="פנים ${i + 1}"></button>`).join('')}</div>
      <div class="row"><button type="button" class="ghost" data-i="-1">אף אחד מהם</button>
        ${left ? `<button type="button" class="link" data-i="stop">לדלג על שאר התמונות הקבוצתיות (${left})</button>` : ''}</div>`;
    box.hidden = false;
    box.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const done = v => { S.pickResolve = null; box.hidden = true; box.innerHTML = ''; resolve(v); };
    S.pickResolve = done;
    box.onclick = e => {
      const b = e.target.closest('[data-i]');
      if (b) done(b.dataset.i === 'stop' ? 'stop' : +b.dataset.i);
    };
  });
}

// מחליט מה נלמד: תמונות של אדם אחד, ומתמונות קבוצתיות – הפרצוף הנכון.
// שאר האנשים בתמונה קבוצתית (שלא רשומים) מוחזרים כ"לא מוכרים"
async function choose(found, existing, selfPid, limit, stats, ask) {
  await refreshGallery();
  const belongsToOther = f => {
    const m = S.gallery.best(f.vec, S.settings.threshold);
    return m.pid !== null && m.pid !== selfPid;
  };
  // בהרשמה, תמונה של אדם אחד לא נפסלת כאן: אם הוא דומה למישהו רשום, תופיע אזהרה במסך האישור
  const singles = selfPid === null ? found.singles : found.singles.filter(f => !belongsToOther(f) || (stats.others++, false));
  const picked = [];       // מה שבחרת בעצמך
  const auto = [];         // מה שהמערכת בחרה לבד מתוך תמונות קבוצתיות
  const decided = [];      // תמונות קבוצתיות שהוחלט בהן מי האדם (או שאף אחד מהם)
  let pending = [];
  for (const g of found.groups) {
    const rest = g.filter(f => !belongsToOther(f));
    rest.canvas = g.canvas;
    if (!rest.length) stats.allKnown++;
    else if (rest.length === 1) auto.push(rest[0]);   // כל השאר כבר רשומים בשם אחר
    else pending.push(rest);
  }
  const anchorNow = () => (existing.length || picked.length ? meanVec([...existing, ...picked.map(f => f.vec)])
    : medoid([...singles, ...auto]));
  let asked = 0;
  while (pending.length) {
    const anchor = anchorNow();
    const still = [];
    for (const g of pending) {
      const i = anchor ? clearPick(g, anchor) : -1;
      if (i >= 0) { auto.push(g[i]); decided.push({ g, chosen: g[i] }); } else still.push(g);
    }
    if (!still.length) break;
    if (asked >= UPLOAD.maxAsk || picked.length + auto.length >= limit) { stats.unresolved += still.length; break; }
    const g = still.shift();
    const ans = await ask(g, still.length);
    asked++;
    if (ans === 'stop') { stats.unresolved += still.length + 1; break; }
    if (ans >= 0) picked.push(g[ans]); else stats.noneOfThem++;
    decided.push({ g, chosen: ans >= 0 ? g[ans] : null, byYou: true });
    pending = still;
  }
  // מה שהמערכת בחרה לבד חייב להיות דומה לשאר התמונות של אותו אדם
  const pool = [...singles, ...auto];
  const anchor = anchorNow();
  const ok = anchor ? pool.filter(f => dot(f.vec, anchor) >= ENROLL.samePerson) : pool;
  stats.odd += pool.length - ok.length;
  const room = Math.max(0, limit - picked.length);
  const spread = ok.length <= room ? ok : Array.from({ length: room }, (_, i) => ok[Math.floor(i * ok.length / room)]);
  const okSet = new Set(ok);
  const unknowns = [];
  for (const d of decided) {
    // אם הבחירה האוטומטית נפסלה בבדיקה, לא בטוח מי בתמונה – לא מוסיפים ממנה כלום
    if (!d.byYou && !okSet.has(d.chosen)) continue;
    if (!d.g.canvas) continue;
    for (const f of d.g) if (f !== d.chosen) unknowns.push({ canvas: d.g.canvas, box: f.box });
  }
  return { keep: [...picked.slice(0, limit), ...spread], unknowns };
}

// "לא מוכר" מתמונה: נשמרת רק תמונה חתוכה סביב הפנים ומסגרת, בלי חתימת פנים.
// כל אדם מקבל דף משלו (card). נמחק לבד בתום התקופה, ואפשר לרשום אותו אחרי שהסכים וחתם.
const newCard = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

async function saveStranger(canvas, box, card) {
  const [x, y, w, h] = box;
  const side = 3 * Math.max(w, h);
  const out = Math.round(Math.min(640, Math.max(320, side)));   // מספיק גדול כדי ללמוד ממנה אחר כך
  const k = out / side, sx = x + w / 2 - side / 2, sy = y + h / 2 - side / 2;
  const c = document.createElement('canvas');
  c.width = c.height = out;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, out, out);
  ctx.drawImage(canvas, sx, sy, side, side, 0, 0, out, out);
  await S.store.addEvent(null, null, await toJpeg(c, 0.85), [(x - sx) * k, (y - sy) * k, w * k, h * k].map(Math.round), { card });
}

async function addUnknowns(unknowns) {
  for (const u of unknowns) await saveStranger(u.canvas, u.box, newCard());
  if (unknowns.length) await S.store.audit('הוספת "לא מוכרים" מתמונה קבוצתית', `${unknowns.length} פנים`);
  return unknowns.length;
}

async function eventFace(id, margin = 0.4, size = 160) {
  const ev = await S.store.getEvent(id);
  const blob = ev?.box && await S.store.eventImage(id);
  if (!blob) return null;
  const bmp = await createImageBitmap(blob);
  const c = cropFace(bmp, ev.box, margin, size);
  bmp.close?.();
  return c;
}

// ---------- תמונה -> דף לכל אדם לא מוכר ----------
// החתימות מחושבות רק בזיכרון, כדי לדעת מי רשום ומי אותו אדם בכמה תמונות, ונזרקות בסוף.
async function findStrangers(files, busyEl) {
  const st = { noFace: 0, small: 0, smallFaces: 0, unreadable: 0, skipped: 0 };
  await refreshGallery();
  const known = new Map();
  const faces = [];
  busyEl.hidden = false;
  try {
    const total = Math.min(files.length, UPLOAD.maxFiles);
    let i = 0;
    for await (const c of imageCanvases(files, st)) {
      busyEl.textContent = total > 1 ? `בודק תמונה ${++i} מתוך ${total}…` : (++i, 'בודק את התמונה…');
      const found = await S.engine.detect(c);
      if (!found.length) { st.noFace++; continue; }
      const big = found.filter(f => Math.min(f.box[2], f.box[3]) >= UPLOAD.minFace);
      st.smallFaces += found.length - big.length;
      if (!big.length) { st.small++; continue; }
      for (const f of big) {
        const vec = await S.engine.embed(c, f);
        const m = S.gallery.best(vec, S.settings.threshold);
        if (m.pid !== null) known.set(m.name, (known.get(m.name) || 0) + 1);
        else faces.push({ vec, box: f.box, canvas: c, photo: i });
      }
    }
    busyEl.textContent = 'מסדר את האנשים…';
    // מי שכבר יש לו דף – התמונה החדשה נוספת לדף שלו
    const existing = [];
    if (faces.length) {
      for (const card of (await S.store.strangerCards()).slice(0, 60)) {
        try { existing.push({ card: card.card, vec: await embedEvent(card.cover) }); } catch { /* מדלגים */ }
      }
    }
    const groups = [];
    for (const f of faces) {
      let best = null, score = ENROLL.samePerson;
      for (const g of groups) {
        if (g.photos.has(f.photo)) continue;   // שני אנשים מאותה תמונה הם לא אותו אדם
        const sc = dot(f.vec, meanVec(g.vecs));
        if (sc > score) { score = sc; best = g; }
      }
      if (!best) {
        let ex = null, exScore = ENROLL.samePerson;
        for (const e of existing) {
          if (e.taken) continue;
          const sc = dot(f.vec, e.vec);
          if (sc > exScore) { exScore = sc; ex = e; }
        }
        if (ex) ex.taken = true;
        best = { vecs: ex ? [ex.vec] : [], photos: new Set(), faces: [], card: ex ? ex.card : newCard(), old: !!ex };
        groups.push(best);
      }
      best.vecs.push(f.vec);
      best.photos.add(f.photo);
      best.faces.push(f);
    }
    busyEl.textContent = 'שומר…';
    for (const g of groups) for (const f of g.faces) await saveStranger(f.canvas, f.box, g.card);
    const fresh = groups.filter(g => !g.old).length, old = groups.length - fresh;
    if (groups.length) await S.store.audit('הוספת "לא מוכרים" מתמונה', `${fresh} חדשים${old ? `, ${old} קיימים` : ''}`);
    faces.length = 0;
    const parts = [];
    if (fresh) parts.push(fresh === 1 ? 'נמצא אדם לא מוכר אחד. יש לו דף משלו למטה' : `נמצאו ${fresh} אנשים לא מוכרים. לכל אחד דף משלו למטה`);
    if (old) parts.push(old === 1 ? 'אדם אחד כבר היה ברשימה, והתמונה נוספה לדף שלו' : `${old} אנשים כבר היו ברשימה, והתמונה נוספה לדף שלהם`);
    if (!groups.length && (known.size || st.noFace || st.small)) parts.push('לא נמצאו אנשים לא מוכרים');
    if (known.size) parts.push(`זוהו אנשים רשומים: ${[...known.keys()].join(', ')}`);
    const inN = n => (n === 1 ? 'באחת התמונות' : `ב-${n} תמונות`);
    if (st.noFace) parts.push(files.length === 1 ? 'לא נמצאו פנים בתמונה' : `${inN(st.noFace)} לא נמצאו פנים`);
    if (st.small || st.smallFaces) parts.push('פנים קטנות מדי לא נבדקו (כדאי תמונה מקרוב יותר)');
    if (st.unreadable) parts.push(st.unreadable === 1 ? 'תמונה אחת לא נפתחה' : `${st.unreadable} תמונות לא נפתחו`);
    if (st.skipped) parts.push(`${st.skipped} לא נבדקו (עד ${UPLOAD.maxFiles} בכל פעם)`);
    return { text: parts.join('. ') + '.', ok: groups.length > 0 || known.size > 0 };
  } finally { busyEl.hidden = true; }
}

let strangerBusy = false;
$('strPhotos').onclick = () => {
  if (uploadBusy || strangerBusy) return toast('רגע, עוד בודק את התמונות הקודמות', true);
  $('strPhotosIn').click();
};
$('strPhotosIn').onchange = async () => {
  const files = [...$('strPhotosIn').files];
  $('strPhotosIn').value = '';
  if (!files.length) return;
  strangerBusy = true;
  $('strMsg').textContent = '';
  try {
    const res = await findStrangers(files, $('strBusy'));
    if (S.view === 'people') { await renderPeople(); msg($('strMsg'), res.text, res.ok); }
    else toast(res.text, !res.ok);
  } catch (err) {
    console.error(err);
    toast('משהו השתבש בבדיקת התמונות. אפשר לנסות שוב', true);
  } finally { strangerBusy = false; }
};

async function renderStrangers() {
  const cards = await S.store.strangerCards();
  $('strList').innerHTML = cards.length ? `<div class="strangers">${cards.map(c => `
    <button type="button" class="stranger" data-card="${esc(c.card)}"><img data-face-of="${c.cover}" alt="">
      <b>אדם לא מוכר</b><span>${c.ids.length === 1 ? 'תמונה אחת' : `${c.ids.length} תמונות`}</span><span>נוסף ${esc(shortDay(c.first))}</span></button>`).join('')}</div>`
    : '';
  for (const img of $('strList').querySelectorAll('img[data-face-of]')) {
    const face = await eventFace(+img.dataset.faceOf, 0.4, 176);
    if (face) img.src = blobUrl(await toJpeg(face, 0.85));
  }
}

const shortDay = iso => new Date(iso).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric' });

async function renderStranger() {
  const card = (await S.store.strangerCards()).find(c => c.card === S.cardId);
  if (!card) return go('people');
  S.strangerIds = card.ids;
  const face = await eventFace(card.cover, 0.4, 240);
  $('stFace').src = face ? blobUrl(await toJpeg(face, 0.85)) : '';
  $('stInfo').textContent = `${card.ids.length === 1 ? 'תמונה אחת' : `${card.ids.length} תמונות`}, נוסף ב-${fmt(card.first)}. `
    + `נשמרת רק תמונה, בלי חתימת פנים. אם לא נרשם, הוא יימחק לבד אחרי ${S.settings.retention} ימים.`;
  const persons = await S.store.listPersons();
  $('stPerson').innerHTML = '<option value="">בוחרים אדם רשום…</option>'
    + persons.map(p => `<option value="${p.id}">${esc(p.name)} #${p.id}</option>`).join('');
  $('stPerson').disabled = $('stAssign').disabled = !persons.length;
  const cells = [];
  for (const id of card.ids) {
    const c = await eventFace(id, 0.8, 200);
    if (c) cells.push(`<button type="button" data-view-event="${id}"><img src="${blobUrl(await toJpeg(c, 0.85))}" alt=""></button>`);
  }
  $('stShots').innerHTML = cells.join('');
}

$('stEnroll').onclick = () => {
  if (!S.cardId) return;
  S.enroll = null;
  S.enrollCard = S.cardId;
  go('enroll');
};

$('stAssign').onclick = async () => {
  const pid = +$('stPerson').value;
  if (!pid) return toast('צריך לבחור אדם מהרשימה', true);
  const name = await personName(pid);
  if (!(await ask(`זה בטוח ${name}? התמונות יעברו אליו/ה, והמערכת תלמד מהן.`, 'כן, לשייך'))) return;
  const ids = S.strangerIds || [];
  try {
    $('stAssign').disabled = true;
    await learnFromEvents(pid, ids.slice(0, LEARN.maxPick));
    if (ids.length > LEARN.maxPick) await S.store.assignEvents(ids.slice(LEARN.maxPick), pid);
    toast(`התמונות שויכו ל${name}`);
    S.personId = pid;
    go('person');
  } catch (err) {
    toast(err instanceof LearnError ? err.message : 'משהו השתבש. אפשר לנסות שוב', true);
    if (!(err instanceof LearnError)) console.error(err);
  } finally { $('stAssign').disabled = false; }
};

$('stDelete').onclick = async () => {
  if (!(await ask('למחוק את האדם הזה ואת התמונות שלו מהרשימה? אי אפשר לבטל את זה.', 'מחיקה'))) return;
  await S.store.deleteEvents(S.strangerIds || []);
  toast('נמחק');
  go('people');
};

function uploadReport(kind, kept, st) {
  if (kind === 'video' && st.badVideo) return 'לא הצלחתי לפתוח את הסרטון. אפשר לנסות סרטון אחר, או תמונות';
  const parts = [];
  if (kind === 'video') {
    if (!kept) parts.push('לא נמצאו בסרטון פנים ברורות. כדאי להסריט מקרוב ובאור טוב');
    if (st.odd) parts.push('בחלק מהסרטון נראה אדם אחר, וזה לא נקלט');
  } else if (kind === 'snap') {
    if (st.noFace) parts.push('לא נמצאו פנים. צריך להסתכל למצלמה, באור טוב');
    if (st.small) parts.push('הפנים קטנות מדי. צריך להתקרב קצת');
    if (st.odd) parts.push('נראה שזה אדם אחר מהתמונות הקודמות');
  } else {
    const inN = n => (n === 1 ? 'באחת' : `ב-${n}`);
    if (st.noFace) parts.push(`${inN(st.noFace)} לא נמצאו פנים`);
    if (st.small) parts.push(`${inN(st.small)} הפנים קטנות מדי (צריך תמונה מקרוב יותר)`);
    if (st.odd) parts.push(st.odd === 1 ? 'אחת נראית של אדם אחר' : `${st.odd} נראות של אדם אחר`);
    if (st.unreadable) parts.push(st.unreadable === 1 ? 'אחת לא נפתחה' : `${st.unreadable} לא נפתחו`);
    if (st.skipped) parts.push(`${st.skipped} לא נבדקו (עד ${UPLOAD.maxFiles} בכל פעם)`);
  }
  if (st.allKnown) parts.push('בתמונה יש רק אנשים שכבר רשומים בשם אחר');
  if (st.others) parts.push('פנים של אדם שכבר רשום בשם אחר לא נלמדו');
  if (st.newUnknown) parts.push(st.newUnknown === 1 ? 'אדם אחר מהתמונה נוסף ל"לא מוכרים", ויש לו דף משלו בדף "אנשים"'
    : `${st.newUnknown} אנשים אחרים מהתמונות נוספו ל"לא מוכרים", לכל אחד דף משלו בדף "אנשים"`);
  if (st.unresolved) parts.push(`דילגתי על ${st.unresolved === 1 ? 'תמונה קבוצתית אחת' : st.unresolved + ' תמונות קבוצתיות'}`);
  return parts.join('. ');
}

async function readUpload(kind, files, { existing, selfPid, limit, name, busyEl, pickEl }) {
  const stats = { noFace: 0, small: 0, unreadable: 0, skipped: 0, badVideo: false, odd: 0, others: 0,
                  allKnown: 0, unresolved: 0, noneOfThem: 0, newUnknown: 0 };
  busyEl.hidden = false;
  busyEl.textContent = kind === 'video' ? 'בודק את הסרטון…' : 'בודק…';
  let found;
  try {
    const src = kind === 'video' ? videoCanvases(files[0], stats) : imageCanvases(files, stats);
    const total = kind === 'photos' ? ` מתוך ${Math.min(files.length, UPLOAD.maxFiles)}` : '';
    found = await collectFaces(src, stats, UPLOAD.minFace, i => {
      busyEl.textContent = kind === 'video' ? `בודק את הסרטון… ${i}` : `בודק תמונה ${i}${total}…`;
    }, kind !== 'video');   // מסרטון לא מוסיפים "לא מוכרים" – היו יוצאים עשרות כפולים
  } finally { busyEl.hidden = true; }
  const { keep, unknowns } = await choose(found, existing, selfPid, limit, stats, (g, left) => askWhichFace(pickEl, name, g, left));
  stats.newUnknown = await addUnknowns(unknowns);
  return { keep, report: uploadReport(kind, keep.length, stats) };
}

function bindUpload(prefix, handler) {
  for (const [btn, kind] of [['Photos', 'photos'], ['Video', 'video'], ['Record', 'video']]) {
    const input = $(prefix + btn + 'In');
    $(prefix + btn).onclick = () => { if (handler.ready()) input.click(); };
    input.onchange = async () => {
      const files = [...input.files];
      input.value = '';
      if (!files.length) return;
      try { await handler.run(kind, files); }
      catch (err) { console.error(err); toast('משהו השתבש בבדיקת הקבצים. אפשר לנסות שוב', true); }
    };
  }
  return handler;
}

let uploadBusy = false;
const enrollUpload = bindUpload('e3', {
  ready() {
    if (!S.enroll?.signature) { toast('אי אפשר להוסיף תמונות לפני החתימה על ההסכמה', true); return false; }
    if (uploadBusy) { toast('רגע, עוד בודק את התמונות הקודמות', true); return false; }
    if (S.enroll.vecs.length >= ENROLL.max) { msg($('e3Msg'), `יש כבר ${ENROLL.max} תמונות. אפשר להמשיך לאישור`, true); return false; }
    return true;
  },
  async run(kind, files) {
    const p = S.enroll;
    uploadBusy = true;
    let res;
    try {
      res = await readUpload(kind, files, { existing: p.vecs, selfPid: null, limit: ENROLL.max - p.vecs.length,
        name: p.name, busyEl: $('e3Busy'), pickEl: $('e3Pick') });
    } finally { uploadBusy = false; }
    if (S.enroll !== p) return;
    const { keep, report } = res;
    p.vecs.push(...keep.map(k => k.vec));
    if (!p.thumb && keep.length) p.thumb = keep[0].thumb;   // בזיכרון בלבד
    updateEnrollCount();
    const left = enrollMin(p) - p.vecs.length;
    const head = keep.length ? `${taken(keep.length)}.` : 'לא נקלטה תמונה.';
    const tail = left <= 0 ? ' אפשר להמשיך לאישור, או להוסיף עוד.'
      : ` צריך עוד ${left === 1 ? 'תמונה אחת' : left}${kind === 'snap' ? ', מזווית קצת אחרת' : ''}.`;
    msg($('e3Msg'), `${head}${report ? ' ' + report + '.' : ''}${tail}`, keep.length > 0);
  },
});

bindUpload('p', {
  ready() {
    if (!$('pUpConfirm').checked) { toast('קודם מסמנים שהתמונות הן של האדם הזה', true); return false; }
    if (uploadBusy) { toast('רגע, עוד בודק את התמונות הקודמות', true); return false; }
    return true;
  },
  async run(kind, files) {
    const pid = S.personId;
    const name = await personName(pid);
    uploadBusy = true;
    let res;
    try {
      res = await readUpload(kind, files, { existing: await S.store.embeddingsOf(pid), selfPid: pid, limit: LEARN.maxPick,
        name, busyEl: $('pBusy'), pickEl: $('pPick') });
    } finally { uploadBusy = false; }
    if (S.view !== 'person' || S.personId !== pid) return;
    const { keep, report } = res;
    if (!keep.length) return msg($('pUpMsg'), 'לא נקלטו תמונות. ' + report, false);
    await S.store.addEmbeddings(pid, keep.map(k => k.vec), SOURCE.UPLOAD, ADMIN);
    await renderPerson();
    msg($('pUpMsg'), `${taken(keep.length)}. מעכשיו המערכת תזהה את ${name}.${report ? ' ' + report + '.' : ''}`, true);
  },
});

// ---------- אנשים ----------
async function renderPeople() {
  const persons = await S.store.listPersons();
  $('peopleList').innerHTML = persons.length ? `<div class="list">${persons.map(p => `
    <div class="item"><div class="grow"><div class="who">${esc(p.name)} <span class="muted">#${p.id}</span></div>
      <div class="muted">${p.samples ? `${p.samples} חתימות פנים` : '<span class="bad">ממתין ללמידה</span>'} · נרשם ${esc(fmt(p.approved_at))}</div></div>
      <button class="ghost" data-person="${p.id}">פתיחה</button></div>`).join('')}</div>`
    : '<p class="muted">אין עדיין אנשים רשומים.</p>';
  $('strMsg').textContent = '';
  await renderStrangers();
}

async function renderPerson() {
  const p = await S.store.person(S.personId);
  if (!p) return go('people');
  nameCache.set(p.id, p.name);
  $('pName').textContent = `${p.name} #${p.id}`;
  const parts = [];
  if (p.sources.enroll) parts.push(`${p.sources.enroll} מההרשמה`);
  if (p.sources.camera) parts.push(`${p.sources.camera} שסומנו מהמצלמה`);
  if (p.sources.upload) parts.push(`${p.sources.upload} מתמונות או סרטון`);
  if (p.sources.auto) parts.push(`${p.sources.auto} שהמערכת למדה לבד`);
  $('pInfo').textContent = `נרשם על ידי ${ADMIN} ב-${fmt(p.approved_at)}.` + (p.samples ? ` ${p.samples} חתימות פנים שמורות (מספרים בלבד, בלי תמונות): ${parts.join(' · ')}.` : '');
  $('pWaiting').hidden = !!p.samples;
  $('pWaiting').textContent = `ממתין ללמידה. המערכת עוד לא מכירה את הפנים של ${p.name}. כשהוא/היא יעבור/תעבור מול המצלמה בזמן שמירה, הפנים יופיעו למטה – מסמנים אותן ומאשרים.`;
  $('pLearnTitle').textContent = p.samples ? 'הוספת תמונות מהמצלמה (לשיפור הזיהוי)' : 'לימוד הפנים מהמצלמה';
  $('pConfirmText').textContent = `אלה התמונות של ${p.name}, ואני מאשר/ת את הלימוד`;
  $('pConfirm').checked = false;
  $('pConsent').textContent = p.consent;
  $('pUpConfirmText').textContent = `אני בוחר/ת תמונות או סרטון שבהם מופיע/ה ${p.name}`;
  $('pUpConfirm').checked = false;
  $('pUpMsg').textContent = '';
  $('pSignature').src = p.signature;
  const faces = await S.store.unknownFaces();
  $('pLearnForm').hidden = !faces.length;
  if (!faces.length) {
    $('pLearnHelp').textContent = `אין עדיין פנים לא מוכרות מהימים האחרונים. מפעילים שמירה, ${p.name} עובר/ת מול המצלמה, ואז חוזרים לדף הזה.`;
    $('pFaces').innerHTML = '';
    return;
  }
  $('pLearnHelp').textContent = `אלה פנים שהמצלמה ראתה ב-7 הימים האחרונים ולא זיהתה. מסמנים רק את התמונות של ${p.name} (עד ${LEARN.maxPick}). מומלץ 3-5 תמונות, מכמה מעברים שונים.`;
  const cells = [];
  for (const e of faces) {
    const blob = await S.store.eventImage(e.id);
    if (!blob) continue;
    const bmp = await createImageBitmap(blob);
    const url = blobUrl(await toJpeg(cropFace(bmp, e.box, 0.4, 160), 0.85));
    bmp.close?.();
    cells.push(`<label class="face-pick"><input type="checkbox" name="pick" value="${e.id}"><img src="${url}" alt=""><span class="muted">${esc(fmt(e.ts))}</span></label>`);
  }
  $('pFaces').innerHTML = cells.join('');
}

$('pFaces').addEventListener('change', e => {
  if (e.target.name === 'pick' && $('pFaces').querySelectorAll('input:checked').length > LEARN.maxPick) {
    e.target.checked = false;
    toast(`אפשר לסמן עד ${LEARN.maxPick} תמונות`, true);
  }
});

class LearnError extends Error {}

async function embedEvent(id) {
  const ev = await S.store.getEvent(id);
  if (!ev) throw new LearnError('אחת התמונות כבר נמחקה');
  if (ev.person_id !== null) throw new LearnError('אחת התמונות כבר שייכת לאדם רשום');
  const blob = await S.store.eventImage(id);
  if (!blob || !ev.box) throw new LearnError('אחת התמונות לא מתאימה ללימוד');
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close?.();
  const faces = await S.engine.detect(c);
  let best = null, bestIou = 0;
  for (const f of faces) { const v = iou(f.box, ev.box); if (v > bestIou) { bestIou = v; best = f; } }
  if (!best || bestIou < 0.3) throw new LearnError('באחת התמונות לא נמצאו פנים ברורות. כדאי לבחור תמונה אחרת');
  if (Math.min(best.box[2], best.box[3]) < LEARN.minFace) throw new LearnError('באחת התמונות הפנים קטנות מדי');
  return S.engine.embed(c, best);
}

// מלמד את המערכת את הפנים של אדם רשום מתוך תמונות שהאחראי סימן
async function learnFromEvents(pid, ids, fromQuestion = false) {
  ids = [...new Set(ids)];
  if (!ids.length) throw new LearnError('צריך לסמן לפחות תמונה אחת');
  if (ids.length > LEARN.maxPick) throw new LearnError(`אפשר לסמן עד ${LEARN.maxPick} תמונות בכל פעם`);
  const vecs = [];
  for (const id of ids) vecs.push(await embedEvent(id));
  const th = S.settings.threshold;
  // כל שתי תמונות שסומנו צריכות "לזהות" זו את זו כאותו אדם
  for (let i = 0; i < vecs.length; i++) for (let j = i + 1; j < vecs.length; j++) {
    if (dot(vecs[i], vecs[j]) < th) throw new LearnError('נראה שהתמונות שסימנת הן לא של אותו אדם. צריך לסמן רק את התמונות שלו');
  }
  const mean = normalize(vecs.reduce((acc, v) => acc.map((x, i) => x + v[i]), new Float32Array(128)));
  const existing = await S.store.embeddingsOf(pid);
  if (existing.length && !fromQuestion) {
    const em = normalize(existing.reduce((acc, v) => acc.map((x, i) => x + v[i]), new Float32Array(128)));
    if (dot(em, mean) < ENROLL.samePerson) throw new LearnError('התמונות שסימנת לא דומות לפנים שכבר נלמדו לאדם הזה');
  }
  await refreshGallery();
  const other = S.gallery.best(mean, th);
  if (other.pid !== null && other.pid !== pid) throw new LearnError(`התמונות דומות לאדם אחר שכבר רשום (מספר רישום ${other.pid})`);
  await S.store.addEmbeddings(pid, vecs, SOURCE.CAMERA, ADMIN);
  await S.store.assignEvents(ids, pid);
  return vecs.length;
}

$('pLearnBtn').onclick = async () => {
  try {
    if (!$('pConfirm').checked) throw new LearnError('צריך לסמן שאלה התמונות של האדם הזה');
    const ids = [...$('pFaces').querySelectorAll('input:checked')].map(i => +i.value);
    $('pLearnBtn').disabled = true;
    const n = await learnFromEvents(S.personId, ids);
    toast(`נלמדו ${n} תמונות. מעכשיו המערכת תזהה את ${await personName(S.personId)}`);
    await renderPerson();
  } catch (err) {
    toast(err.message, true);
  } finally { $('pLearnBtn').disabled = false; }
};

$('pDelete').onclick = async () => {
  const name = await personName(S.personId);
  if (!(await ask(`למחוק את ${name} וכל המידע שלו? אי אפשר לבטל את זה.`, 'מחיקה'))) return;
  await S.store.deletePerson(S.personId);
  nameCache.delete(S.personId);
  toast(`מספר רישום ${S.personId} נמחק עם כל המידע שלו`);
  go('people');
};

// ---------- שאלות ----------
async function renderQuestions() {
  const qs = await S.store.openQuestions();
  updateQuestionBadge(qs.length);
  if (!qs.length) { $('questionList').innerHTML = '<p class="muted">אין כרגע שאלות פתוחות.</p>'; return; }
  const rows = [];
  for (const q of qs) {
    const ev = await S.store.getEvent(q.event_id);
    const blob = await S.store.eventImage(q.event_id);
    let url = '';
    if (ev?.box && blob) {
      const bmp = await createImageBitmap(blob);
      url = blobUrl(await toJpeg(cropFace(bmp, ev.box, 0.4, 200), 0.85));
      bmp.close?.();
    }
    rows.push(`<div class="item"><img src="${url}" alt="" style="width:96px;height:96px">
      <div class="grow"><div class="who">זה ${esc(q.name)} <span class="muted">#${q.person_id}</span>?</div>
      <div class="muted">${esc(fmt(q.ts))} · דמיון ${q.score.toFixed(2)}</div>
      <div class="row"><button data-answer="yes" data-q="${q.id}">כן</button>
        <button class="ghost" data-answer="no" data-q="${q.id}">לא</button>
        <button class="link" data-answer="skip" data-q="${q.id}">לא יודע/ת</button></div></div></div>`);
  }
  $('questionList').innerHTML = `<div class="list">${rows.join('')}</div>`;
}

$('questionList').addEventListener('click', async e => {
  const b = e.target.closest('[data-answer]');
  if (!b) return;
  const q = await S.store.getQuestion(+b.dataset.q);
  if (!q) { toast('השאלה כבר נענתה', true); return renderQuestions(); }
  const name = await personName(q.person_id);
  if (b.dataset.answer === 'yes') {
    try {
      await learnFromEvents(q.person_id, [q.event_id], true);
      await S.store.closeQuestion(q.id, 'yes');
      toast(`תודה. התמונה נשמרה כדוגמה נוספת של ${name}`);
    } catch (err) {
      await S.store.closeQuestion(q.id, 'error');
      toast(`לא נלמד: ${err.message}`, true);
    }
  } else {
    await S.store.closeQuestion(q.id, b.dataset.answer);
    toast('תודה. שום דבר לא נשמר');
  }
  renderQuestions();
});

// ---------- יומן ----------
async function renderEvents() {
  await refreshGallery();
  $('retentionNote').textContent = `אירועים ותמונות נמחקים לבד אחרי ${S.settings.retention} ימים.`;
  $('eventList').innerHTML = await personCards(await S.store.listEvents(2000));
  const audit = await S.store.listAudit(100);
  $('auditList').innerHTML = `<div class="list">${audit.map(a => `<div class="item"><div class="grow">
    <div class="who">${esc(a.action)}</div><div class="muted">${esc(fmt(a.ts))}${a.details ? ' · ' + esc(a.details) : ''}</div></div></div>`).join('')}</div>`;
  loadThumbs($('eventList'));
}

// ---------- הגדרות ----------
const FIELDS = { sThreshold: 'threshold', sInterval: 'interval', sRetention: 'retention', sCooldown: 'cooldown',
  sOrg: 'org', sPurpose: 'purpose', sContact: 'contact' };
const CHECKS = { sAutoLearn: 'autoLearn', sAsk: 'ask', sSound: 'sound', sAlertKnown: 'alertKnown' };

async function fillCameraList() {
  const cams = await listCameras();
  const sel = $('sCamera');
  const known = cams.some(c => c.deviceId === S.settings.cameraId);
  sel.innerHTML = '<option value="">אוטומטי (בטלפון: המצלמה האחורית)</option>'
    + cams.map((c, i) => `<option value="${esc(c.deviceId)}">${esc(c.label || `מצלמה ${i + 1}`)}</option>`).join('')
    + (S.settings.cameraId && !known ? `<option value="${esc(S.settings.cameraId)}">${esc(S.settings.cameraLabel || 'המצלמה שנבחרה')} (לא מחוברת עכשיו)</option>` : '');
  sel.value = S.settings.cameraId || '';
  $('sCameraHelp').textContent = cams.length && !cams[0].label
    ? 'כדי לראות את שמות המצלמות, מפעילים פעם אחת "התחלת שמירה" ומאשרים את המצלמה, ואז חוזרים לכאן.'
    : 'מצלמת אבטחה במחשב: בוחרים כאן "OBS Virtual Camera" (ההסבר המלא במדריך החיבור למערכת מצלמות).';
}

async function renderSettings() {
  await fillCameraList();
  for (const [id, k] of Object.entries(FIELDS)) $(id).value = S.settings[k];
  for (const [id, k] of Object.entries(CHECKS)) $(id).checked = !!S.settings[k];
  $('backupMsg').textContent = '';
}

$('settingsForm').addEventListener('submit', async e => {
  e.preventDefault();
  const next = { ...S.settings };
  for (const [id, k] of Object.entries(FIELDS)) next[k] = typeof DEFAULTS[k] === 'number' ? Number($(id).value) : $(id).value.trim();
  for (const [id, k] of Object.entries(CHECKS)) next[k] = $(id).checked;
  const bad = !(next.threshold >= 0.2 && next.threshold <= 0.9) || !(next.interval >= 0.5 && next.interval <= 5)
    || !(Number.isInteger(next.retention) && next.retention >= 1) || !(next.cooldown >= 0);
  if (bad) return toast('אחד הערכים לא תקין', true);
  const sel = $('sCamera');
  next.cameraId = sel.value;
  next.cameraLabel = sel.value ? sel.selectedOptions[0].textContent.replace(/ \(לא מחוברת עכשיו\)$/, '') : '';
  const cameraChanged = next.cameraId !== (S.settings.cameraId || '');
  S.settings = next;
  if (cameraChanged && S.guarding) { stopGuard(); await startGuard(); }   // עובר מיד למצלמה החדשה
  await S.store.saveSettings(next);
  toast('ההגדרות נשמרו');
});

$('backupBtn').onclick = async () => {
  const text = await S.store.exportBackup();
  const filename = `faceguard-backup-${new Date().toLocaleDateString('en-CA')}.json`;
  const downloads = await S.downloads;
  try {
    if (downloads) {
      await downloads.save({ filename, data: new Blob([text], { type: 'application/json' }) });
    } else if (!window.claude) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } else {
      await navigator.clipboard.writeText(text);
      return msg($('backupMsg'), 'שמירת קבצים לא זמינה כאן, אז הגיבוי הועתק. מדביקים אותו בקובץ טקסט ושומרים בשם faceguard-backup.json', true);
    }
    msg($('backupMsg'), 'קובץ הגיבוי נוצר. כדאי לשמור אותו גם מחוץ לטלפון (למשל בדרייב). הוא מוצפן בסיסמה שלך.', true);
  } catch (err) {
    const why = { declined: 'בוטל', host_unavailable: 'באפליקציה הזאת אי אפשר לשמור קבצים. צריך לפתוח בדפדפן Chrome' }[err?.code];
    msg($('backupMsg'), 'הגיבוי לא נשמר' + (why ? ': ' + why : '. אפשר לנסות שוב'), false);
  }
};

$('eraseBtn').onclick = async () => {
  if (!(await ask('למחוק מהטלפון את כל האנשים, האירועים, ההגדרות והסיסמה? אי אפשר לבטל את זה.', 'מחיקת הכול'))) return;
  stopGuard();
  await S.store.eraseAll();
  S.gallery = new Gallery();
  toast('כל המידע נמחק');
  go('lock');
};

// ---------- הפעלה ----------
async function boot() {
  S.downloads = window.claude?.use ? window.claude.use('downloads').catch(() => null) : Promise.resolve(null);
  try {
    S.store = await Store.open();
  } catch (err) {
    $('loadText').textContent = 'הדפדפן לא מאפשר לשמור מידע, ולכן המערכת לא יכולה לעבוד כאן. ' + (err.message || '');
    return;
  }
  try {
    S.engine = await FaceEngine.load((got, total) => {
      $('loadBar').style.width = Math.round(100 * got / total) + '%';
      $('loadText').textContent = `טוען את קבצי הזיהוי… ${(got / 1048576).toFixed(1)} מתוך ${(total / 1048576).toFixed(1)} MB`;
    });
  } catch (err) {
    console.error(err);
    $('loadText').textContent = 'לא הצלחתי לטעון את קבצי הזיהוי. צריך חיבור לאינטרנט בפעם הראשונה. אפשר לרענן את הדף ולנסות שוב.';
    return;
  }
  await go('lock');
}

window.faceguard = { S, processFrame, learnFromEvents };   // לבדיקות
boot();
