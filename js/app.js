// שומר פנים – גרסת הטלפון. הכול רץ על הטלפון: מצלמה, זיהוי ושמירת המידע (מוצפן).
//
// גבולות שהקוד שומר (כמו בגרסת המחשב):
// - אין הרשמה בלי אישור זהות וחתימה. אי אפשר לצלם או ללמוד פנים לפני החתימה.
// - לאדם לא מוכר לא נשמרת חתימת פנים – רק תמונת אירוע, שנמחקת בתום התקופה.
// - כשהמערכת מתלבטת, האדם מסומן "לא מוכר", ונשאלת שאלה. רק "כן" שומר דוגמה.
// - המערכת רק מתריעה. היא לא פותחת דלתות ולא מחליטה על אף אחד.
import { FaceEngine, Gallery, dot, iou, normalize, sharpness, SHARP_MIN } from './face.js';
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
const UPLOAD = { maxFiles: 30, videoFrames: 30, maxVideoSec: 60, minFace: 40, strangerMinFace: 20, learnScore: 0.6, photoSide: 3200, videoSide: 1280, maxAsk: 6, clearLead: 0.1 };
const LEARN = { maxPick: 10, minFace: 40 };
const MAX_FRAME_W = 960;
const ADMIN = 'מנהל';

const S = {
  store: null, engine: null, settings: { ...DEFAULTS },
  gallery: new Gallery(), galleryVersion: -1,
  stream: null, guarding: false, timer: 0,
  last: { event: {}, alert: {}, learn: {}, question: {} }, lastPurge: 0,
  view: 'loading', personId: null, enroll: null, audio: null,
  strangerMem: [],   // לא מוכרים שנראו בזמן השמירה – בזיכרון בלבד, לא נשמר
};
const STRANGER = { maxShots: 6, gap: 60, minFace: 30 };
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

// מחזיר true, false (ביטול), או 'alt' אם נבחר הכפתור הנוסף
function ask(text, ok = 'כן', alt = '') {
  return new Promise(resolve => {
    $('dialogText').textContent = text;
    $('dialogOk').textContent = ok;
    $('dialogAlt').textContent = alt;
    $('dialogAlt').hidden = !alt;
    $('dialog').classList.toggle('choices', !!alt);
    $('dialog').hidden = false;
    const done = v => { $('dialog').hidden = true; resolve(v); };
    $('dialogOk').onclick = () => done(true);
    $('dialogAlt').onclick = () => done('alt');
    $('dialogCancel').onclick = () => done(false);
  });
}

function msg(el, text, ok) { el.textContent = text; el.className = 'msg ' + (ok ? 'ok' : 'error'); }

const blobUrls = new Set();
function blobUrl(blob) { const u = URL.createObjectURL(blob); blobUrls.add(u); return u; }
function freeBlobUrls() { for (const u of blobUrls) URL.revokeObjectURL(u); blobUrls.clear(); }

// ---------- תמונה קטנה ליד השם של כל רשום ----------
const photoUrls = new Map();   // pid -> כתובת זמנית, או null אם אין תמונה
async function photoUrl(pid) {
  if (!photoUrls.has(pid)) {
    const blob = await S.store.personPhoto(pid);
    photoUrls.set(pid, blob ? URL.createObjectURL(blob) : null);
  }
  return photoUrls.get(pid);
}
function forgetPhotos(pid) {
  for (const [k, u] of photoUrls) if (pid === undefined || k === pid) { if (u) URL.revokeObjectURL(u); photoUrls.delete(k); }
}
function dataUrlBlob(url) {
  if (!url?.startsWith('data:')) return null;
  const [head, b64] = url.split(',');
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: head.slice(5).split(';')[0] });
}
// שומר תמונה לאדם רשום שעוד אין לו (make נקרא רק אם צריך)
async function ensurePhoto(pid, make) {
  const rec = await S.store.get('persons', pid);
  if (!rec || rec.photo) return;
  const blob = await make();
  if (blob && await S.store.setPhoto(pid, blob)) forgetPhotos(pid);
}
const avatar = (pid, name) => `<span class="avatar" data-photo="${pid}">${esc((name || '?').trim().charAt(0))}</span>`;
async function loadAvatars(root) {
  for (const el of root.querySelectorAll('.avatar[data-photo]')) {
    const url = await photoUrl(+el.dataset.photo);
    el.removeAttribute('data-photo');
    if (url && el.isConnected) el.innerHTML = `<img src="${url}" alt="">`;
  }
}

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
  if (view === 'questions' || view === 'events') view = 'people';
  const tab = { person: 'people', stranger: 'people', enroll: 'people' }[view] || view;
  for (const b of $('tabs').querySelectorAll('button')) b.classList.toggle('on', b.dataset.go === tab);
  S.pickResolve?.('stop');   // יציאה מהמסך מבטלת שאלה פתוחה
  freeBlobUrls();
  window.scrollTo(0, 0);
  const render = { home: renderHome, people: renderPeople, person: renderPerson, stranger: renderStranger,
                   settings: renderSettings, enroll: startEnroll }[view];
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
  forgetPhotos();
  S.resumeGuard = false;
  S.strangerMem = [];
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
  for (const k of ['alert', 'event', 'learn']) {
    for (const key of Object.keys(S.last[k])) {
      if (/^\d+$/.test(key) && !S.gallery.names.has(+key)) delete S.last[k][key];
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
    results.push({ pid: match.pid, name: match.name, score: match.score, box: face.box, vec, maybe: unsure ? closest.pid : null });
    if (known && cfg.autoLearn && match.score >= AUTO.minScore && Math.min(face.box[2], face.box[3]) >= AUTO.minFace
        && due(S.last.learn, match.pid, t, AUTO.gap)
        && match.score - S.gallery.runnerUp(vec, match.pid) >= AUTO.margin) {
      toLearn.push([match.pid, vec, face.box]);
    }
  }
  for (const [pid, vec, box] of toLearn) {
    S.last.learn[pid] = t;
    await S.store.addEmbeddings(pid, [vec], SOURCE.AUTO);
    await ensurePhoto(pid, () => toJpeg(cropFace(source, box, 0.35, 160), 0.85));   // מזוהה בביטחון גבוה = תמונה טובה
  }
  for (const r of results) {
    if (r.pid !== null) {
      // אדם רשום: נשמרים רק השם והשעה, בשביל "נראו לאחרונה". בלי תמונה
      if (due(S.last.event, r.pid, t, cfg.cooldown)) { S.last.event[r.pid] = t; await S.store.addEvent(r.pid, r.score, null, null); }
      if (cfg.alertKnown && due(S.last.alert, r.pid, t, cfg.cooldown)) { S.last.alert[r.pid] = t; banner(`✅ זוהה: ${r.name}`, true); }
      continue;
    }
    // לא מוכר: אותו אדם = אותו ריבוע בדף "אנשים"
    const m = strangerFor(r.vec);
    const maybe = cfg.ask && r.maybe !== null && !m.notMaybe.includes(r.maybe) ? r.maybe : null;
    if (m.n < STRANGER.maxShots && t - m.saved >= STRANGER.gap && Math.min(r.box[2], r.box[3]) >= STRANGER.minFace) {
      m.n++; m.saved = t;
      await saveStranger(source, r.box, m.card, maybe);
    }
    if (due(S.last.alert, 'card-' + m.card, t, cfg.cooldown)) {
      S.last.alert['card-' + m.card] = t;
      banner('⚠️ אדם לא מוכר'); beep();
    }
  }
  return results;
}

// מוצא לאיזה ריבוע שייכות פנים לא מוכרות, או פותח ריבוע חדש. הכול בזיכרון בלבד
function strangerFor(vec) {
  let best = null, score = ENROLL.samePerson;
  for (const m of S.strangerMem) {
    const sc = dot(vec, meanVec(m.vecs));
    if (sc > score) { score = sc; best = m; }
  }
  if (!best) {
    best = { card: newCard(), vecs: [], n: 0, saved: -1e9, notMaybe: [] };
    S.strangerMem.push(best);
  }
  if (best.vecs.length < 5) best.vecs.push(vec);
  return best;
}

// בתחילת שמירה: הריבועים שכבר קיימים נטענים לזיכרון, כדי שאדם שחוזר לא יקבל ריבוע חדש
async function loadStrangerMem() {
  S.strangerMem = [];
  for (const c of (await S.store.strangerCards()).slice(0, 60)) {
    try {
      S.strangerMem.push({ card: c.card, vecs: [await embedEvent(c.cover, true)], n: c.ids.length, saved: -1e9, notMaybe: c.notMaybe });
    } catch { /* מדלגים */ }
  }
}

const forgetCard = card => { S.strangerMem = S.strangerMem.filter(m => m.card !== card); };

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
  $('stageEmpty').hidden = true;
  await loadStrangerMem();
  if (!S.stream) return;   // נעצר בינתיים
  S.guarding = true;
  S.stream.getVideoTracks()[0]?.addEventListener('ended', () => {
    if (S.guarding) { stopGuard(); msg($('camMsg'), 'המצלמה נותקה. לוחצים שוב "התחלת שמירה"', false); }
  });
  updateGuardUi();
  guardLoop();
}

function stopGuard() {
  S.guarding = false;
  S.strangerMem = [];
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

// ---------- מסך שמירה ----------
const shortTs = iso => {
  const d = new Date(iso), t = d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? t : `${d.getDate()}.${d.getMonth() + 1} ${t}`;
};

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
    const cards = await S.store.strangerCards();
    updateStrangerBadge(cards.length);
    $('homeLine').innerHTML = `${persons.length === 1 ? 'אדם רשום אחד' : `${persons.length} רשומים`}`
      + (cards.length ? ` · <button class="link" data-go="people">${cards.length === 1 ? 'לא מוכר אחד מחכה' : `${cards.length} לא מוכרים מחכים`}</button>` : '');
    const live = new Set(cards.map(c => c.card));
    const rows = [], seen = new Set();
    for (const e of await S.store.listEvents(200)) {
      const key = e.person_id !== null ? 'p' + e.person_id : e.card && live.has(e.card) ? 'c' + e.card : null;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (e.person_id !== null) {
        const name = S.gallery.names.get(e.person_id) || await personName(e.person_id);
        rows.push(`<button type="button" class="r" data-person="${e.person_id}">${avatar(e.person_id, name)}<b>${esc(name)}</b><span>${esc(shortTs(e.ts))}</span></button>`);
      } else {
        rows.push(`<button type="button" class="r unknown" data-card="${esc(e.card)}"><b>לא מוכר</b><span>${esc(shortTs(e.ts))}</span></button>`);
      }
      if (rows.length >= 5) break;
    }
    $('recentList').innerHTML = rows.length ? `<div class="recent">${rows.join('')}</div>`
      : '<p class="muted">עוד אף אחד. מתחילים שמירה, ומי שעובר מול המצלמה יופיע כאן.</p>';
    await loadAvatars($('recentList'));
  } finally {
    liveBusy = false;
    if (liveAgain) { liveAgain = false; renderHomeLive(true); }
  }
}

function updateStrangerBadge(n) {
  $('strCount').textContent = n;
  $('strCount').hidden = !n;
}

document.addEventListener('click', e => {
  const p = e.target.closest('[data-person]');
  if (p) { S.personId = +p.dataset.person; go('person'); }
  const st = e.target.closest('[data-card]');
  if (st) { S.cardId = st.dataset.card; go('stranger'); }
  const v = e.target.closest('[data-view-event]');
  if (v) viewEvent(+v.dataset.viewEvent);
  const y = e.target.closest('[data-yes]');
  if (y) answerMaybe(y.dataset.yes, true);
  const n = e.target.closest('[data-no]');
  if (n) answerMaybe(n.dataset.no, false);
});


$('viewerDelete').onclick = async () => {
  const id = S.viewing;
  $('viewer').hidden = true;
  if (!id || !(await ask('למחוק את התמונה הזאת? אי אפשר לבטל את זה.', 'מחיקה'))) return;
  await S.store.deleteEvents([id]);
  toast('התמונה נמחקה');
  if (S.view === 'stranger') await renderStranger();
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
  $('e1').hidden = n !== 1;
  $('e3').hidden = n !== 3;
  const at = n === 1 ? 0 : 1;
  [...$('enrollSteps').children].forEach((li, i) => { li.className = i < at ? 'done' : i === at ? 'on' : ''; });
  document.querySelectorAll('.eNameOut').forEach(el => { el.textContent = S.enroll?.name || ''; });
}

async function startEnroll() {
  if (S.enroll && S.enroll.step > 1) return enrollStep(S.enroll.step);
  S.enroll = { step: 1, name: '', signature: null, consent: '', vecs: [], thumb: null, card: S.enrollCard || null };
  S.enrollCard = null;
  $('eName').value = '';
  $('eRead').checked = false;
  $('consentText').textContent = consentText('________');
  clearPad();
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
  if (!card) { p.card = null; updateEnrollCount(); msg($('e3Msg'), 'התמונות של האדם הזה כבר נמחקו. צריך להוסיף תמונות', false); return 0; }
  toast('קולט את הפנים מהתמונה…');
  const vecs = [], ids = [];
  try {
    for (const id of card.ids.slice(0, ENROLL.max)) {
      try { vecs.push(await embedEvent(id)); ids.push(id); }
      catch (err) { if (!(err instanceof LearnError)) throw err; }
    }
  } catch (err) { throw err; }
  if (S.enroll !== p) return 0;
  p.vecs.push(...vecs);
  p.cardIds = card.ids;
  p.fromCard = card.card;
  if (!p.thumb) p.thumb = (await eventFace(ids[0] ?? card.cover))?.toDataURL('image/jpeg', 0.85) || null;
  if (!vecs.length) p.card = null;   // לא הצליח – צריך תמונות רגילות
  updateEnrollCount();
  if (!vecs.length) msg($('e3Msg'), 'הפנים בתמונה הזאת לא ברורות מספיק כדי לזהות לפיהן. צריך להוסיף תמונות ברורות יותר.', false);
  return vecs.length;
}

$('eName').addEventListener('input', () => { $('consentText').textContent = consentText($('eName').value.trim() || '________'); });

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

$('e1Next').onclick = async () => {
  const p = S.enroll;
  const name = $('eName').value.trim();
  if (!name) return toast('צריך להקליד שם', true);
  if (!$('eRead').checked) return toast('צריך לסמן שהאדם קרא ומסכים', true);
  if (!signatureIsDrawn()) return toast('החתימה ריקה. צריך לחתום בתוך המסגרת', true);
  Object.assign(p, { name, signature: pad.toDataURL('image/png'), consent: consentText(name), step: 3 });
  $('e3Cam').hidden = true;
  $('e3Msg').textContent = '';
  updateEnrollCount();
  if (p.card) {   // מאדם מהרשימה: הפנים כבר יש, שומרים מיד
    $('e1Next').disabled = true;
    try {
      if (await enrollFromCard(p) && S.enroll === p) return await finishEnroll(p);
    } catch (err) { console.error(err); toast('משהו השתבש בקליטת הפנים מהתמונה', true); }
    finally { $('e1Next').disabled = false; }
  }
  if (S.enroll === p) enrollStep(3);
};

$('e3Later').onclick = async () => {
  const p = S.enroll;
  if (!p?.signature) return toast('קודם חותמים על ההסכמה', true);
  const id = await S.store.addPerson({ name: p.name, signature: p.signature, consent: p.consent, identityChecked: true }, [], true);
  S.enroll = null;
  toast(`${p.name} נרשם/ה. כשיעבור/תעבור מול המצלמה, יופיע/תופיע ב"לא מוכרים" – לוחצים ובוחרים את השם`);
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
  await finishEnroll(p);
};

// שמירה. אם הפנים דומות לאדם שכבר רשום – שואלים קודם
async function finishEnroll(p) {
  stopEnrollCamera();
  await refreshGallery();
  const dup = S.gallery.best(meanVec(p.vecs), S.settings.threshold);
  if (dup.pid !== null && !(await ask(`הפנים דומות מאוד ל${dup.name}, שכבר רשום/ה. זה אדם אחר?`, 'כן, אדם אחר'))) {
    toast('הרישום לא נשמר. אם זה אותו אדם, אפשר לשייך אותו בדף שלו ב"לא מוכרים"', true);
    return;
  }
  if (S.enroll !== p) return;
  const id = await S.store.addPerson({ name: p.name, signature: p.signature, consent: p.consent, identityChecked: true }, p.vecs, false, dataUrlBlob(p.thumb));
  if (dup.pid !== null) await S.store.audit('אישור רישום למרות דמיון', `מספר רישום ${id} דומה למספר ${dup.pid}`);
  if (p.cardIds?.length) {   // התמונות שלו מ"לא מוכרים" עוברות אליו
    await S.store.assignEvents(p.cardIds, id);
    await S.store.audit('רישום אדם מתמונה', `מספר רישום ${id}`);
    forgetCard(p.fromCard);
  }
  S.enroll = null;
  toast(`${p.name} נרשם/ה. מעכשיו המערכת מזהה אותו/ה`);
  go('people');
}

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
    let canvas;
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const c = fitCanvas(bmp, bmp.width, bmp.height, UPLOAD.photoSide);
      bmp.close?.();
      canvas = c;
    } catch { stats.unreadable++; continue; }
    yield canvas;
    canvas.width = canvas.height = 0;   // משחררים זיכרון: תמונות גדולות עלולות למלא טלפון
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
    const faces = keepImages ? await S.engine.detectFine(c) : await S.engine.detect(c);
    if (!faces.length) { stats.noFace++; continue; }
    const side = f => Math.min(f.box[2], f.box[3]);
    const clear = f => sharpness(c, f.box) >= SHARP_MIN;
    const big = faces.filter(f => side(f) >= minFace);
    const good = big.filter(f => (!keepImages || f.score >= UPLOAD.learnScore) && clear(f));   // רק מפנים ברורות לומדים
    if (!good.length) { if (big.length) stats.blurry++; else stats.small++; continue; }
    const items = [];
    for (const f of good) {
      items.push({ vec: await S.engine.embed(c, f), thumb: cropFace(c, f.box).toDataURL('image/jpeg', 0.85),
        crop: keepImages && faces.length > 1 ? await strangerCrop(c, f.box) : null, photo: i });
    }
    // פנים קטנות או מטושטשות: לא לומדים מהן, אבל הן יכולות להיכנס ל"לא מוכרים"
    const extras = [];
    if (keepImages) for (const f of faces) {
      if (good.includes(f) || side(f) < UPLOAD.strangerMinFace) continue;
      extras.push({ vec: await S.engine.embed(c, f), crop: await strangerCrop(c, f.box), photo: i });
    }
    if (items.length === 1) singles.push(Object.assign(items[0], { extras }));
    else groups.push(Object.assign(items, { extras }));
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
    rest.extras = g.extras;
    if (!rest.length) stats.allKnown++;
    else if (rest.length === 1) auto.push(Object.assign(rest[0], { extras: g.extras }));   // כל השאר כבר רשומים בשם אחר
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
    for (const f of [...d.g, ...(d.g.extras || [])]) if (f !== d.chosen && f.crop) unknowns.push(f);
  }
  for (const f of ok) for (const x of f.extras || []) unknowns.push(x);
  // לא מוסיפים ל"לא מוכרים" מישהו רשום, או את האדם עצמו
  const me = [...picked, ...ok];
  const self = me.length ? meanVec([...existing, ...me.map(f => f.vec)]) : null;
  const strangers = unknowns.filter(f => S.gallery.best(f.vec, S.settings.threshold).pid === null
    && !(self && dot(f.vec, self) >= ENROLL.samePerson));
  return { keep: [...picked.slice(0, limit), ...spread], unknowns: strangers };
}

// "לא מוכר" מתמונה: נשמרת רק תמונה חתוכה סביב הפנים ומסגרת, בלי חתימת פנים.
// כל אדם מקבל דף משלו (card). נמחק לבד בתום התקופה, ואפשר לרשום אותו אחרי שהסכים וחתם.
const newCard = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// חותך את הפנים מהתמונה. מחזיר { blob, box }
async function strangerCrop(canvas, box) {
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
  return { blob: await toJpeg(c, 0.85), box: [(x - sx) * k, (y - sy) * k, w * k, h * k].map(Math.round) };
}

async function saveStranger(canvas, box, card, maybe = null) {
  const crop = await strangerCrop(canvas, box);
  await S.store.addEvent(null, null, crop.blob, crop.box, maybe !== null ? { card, maybe } : { card });
}

// faces: [{ vec, crop, photo }]. דף אחד לכל אדם; מי שכבר יש לו דף – התמונה נוספת אליו.
// החתימות (vec) נשארות בזיכרון בלבד ולא נשמרות
async function saveUnknownFaces(faces, note) {
  if (!faces.length) return { fresh: 0, old: 0 };
  const existing = [];
  for (const card of (await S.store.strangerCards()).slice(0, 60)) {
    try { existing.push({ card: card.card, vec: await embedEvent(card.cover, true) }); } catch { /* מדלגים */ }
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
  for (const g of groups) for (const f of g.faces) await S.store.addEvent(null, null, f.crop.blob, f.crop.box, { card: g.card });
  const fresh = groups.filter(g => !g.old).length, old = groups.length - fresh;
  await S.store.audit(note, `${fresh} חדשים${old ? `, ${old} קיימים` : ''}`);
  return { fresh, old };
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
      const found = await S.engine.detectFine(c);
      if (!found.length) { st.noFace++; continue; }
      const big = found.filter(f => Math.min(f.box[2], f.box[3]) >= UPLOAD.strangerMinFace);
      st.smallFaces += found.length - big.length;
      if (!big.length) { st.small++; continue; }
      for (const f of big) {
        const vec = await S.engine.embed(c, f);
        const m = S.gallery.best(vec, S.settings.threshold);
        if (m.pid !== null) known.set(m.name, (known.get(m.name) || 0) + 1);
        else faces.push({ vec, crop: await strangerCrop(c, f.box), photo: i });
      }
    }
    busyEl.textContent = 'מסדר את האנשים…';
    const { fresh, old } = await saveUnknownFaces(faces, 'הוספת "לא מוכרים" מתמונה');
    faces.length = 0;
    const parts = [];
    if (fresh) parts.push(fresh === 1 ? 'נמצא אדם לא מוכר אחד. הוא מופיע למטה' : `נמצאו ${fresh} אנשים לא מוכרים. הם מופיעים למטה`);
    if (old) parts.push(old === 1 ? 'אדם אחד כבר היה ברשימה, והתמונה נוספה אליו' : `${old} אנשים כבר היו ברשימה, והתמונה נוספה אליהם`);
    if (!fresh && !old && (known.size || st.noFace || st.small)) parts.push('לא נמצאו אנשים לא מוכרים');
    if (known.size) parts.push(`זוהו אנשים רשומים: ${[...known.keys()].join(', ')}`);
    const inN = n => (n === 1 ? 'באחת התמונות' : `ב-${n} תמונות`);
    if (st.noFace) parts.push(files.length === 1 ? 'לא נמצאו פנים בתמונה' : `${inN(st.noFace)} לא נמצאו פנים`);
    if (st.small || st.smallFaces) parts.push('פנים קטנות מדי לא נבדקו (כדאי תמונה מקרוב יותר)');
    if (st.unreadable) parts.push(st.unreadable === 1 ? 'תמונה אחת לא נפתחה' : `${st.unreadable} תמונות לא נפתחו`);
    if (st.skipped) parts.push(`${st.skipped} לא נבדקו (עד ${UPLOAD.maxFiles} בכל פעם)`);
    return { text: parts.join('. ') + '.', ok: fresh + old + known.size > 0 };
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
  await refreshGallery();
  const cards = await S.store.strangerCards();
  const names = new Map((await S.store.listPersons()).map(p => [p.id, p.name]));
  updateStrangerBadge(cards.length);
  $('strTitle').textContent = cards.length ? `לא מוכרים (${cards.length})` : 'לא מוכרים';
  const html = [];
  for (const c of cards) {
    const maybeName = c.maybe !== null ? names.get(c.maybe) || null : null;
    html.push(`<div class="stranger${maybeName ? ' maybe' : ''}">
      <button type="button" data-card="${esc(c.card)}"><img data-face-of="${c.cover}" alt="">
        <b>לא מוכר</b><span>${c.ids.length === 1 ? 'תמונה אחת' : `${c.ids.length} תמונות`} · ${esc(shortDay(c.ts))}</span></button>
      ${maybeName ? `<div class="ask">אולי ${esc(maybeName)}?</div>
        <div class="yn"><button type="button" data-yes="${esc(c.card)}">כן</button><button type="button" class="ghost" data-no="${esc(c.card)}">לא</button></div>` : ''}
    </div>`);
  }
  $('strList').innerHTML = cards.length ? `<div class="strangers">${html.join('')}</div>`
    : '<p class="muted">אין כרגע. מי שהמצלמה לא מכירה, ואנשים מתמונה שתוסיף, יופיעו כאן.</p>';
  for (const img of $('strList').querySelectorAll('img[data-face-of]')) {
    const face = await eventFace(+img.dataset.faceOf, 0.4, 192);
    if (face && img.isConnected) img.src = blobUrl(await toJpeg(face, 0.85));
  }
}

// "אולי זה X?" – כן: התמונות עוברות אליו והמערכת לומדת. לא: ההצעה יורדת
async function answerMaybe(cardId, yes) {
  const card = (await S.store.strangerCards()).find(c => c.card === cardId);
  if (!card || card.maybe === null) return;
  const pid = card.maybe, name = await personName(pid);
  if (yes) {
    try {
      if (!(await learnFromEvents(pid, card.ids.slice(0, LEARN.maxPick), true))) return;
      if (card.ids.length > LEARN.maxPick) await S.store.assignEvents(card.ids.slice(LEARN.maxPick), pid);
      forgetCard(cardId);
      toast(`תודה. מעכשיו המערכת תזהה את ${name} טוב יותר`);
    } catch (err) {
      if (!(err instanceof LearnError)) { console.error(err); return toast('משהו השתבש. אפשר לנסות שוב', true); }
      return toast(err.message, true);
    }
  } else {
    await S.store.clearMaybe(card.ids, pid);
    const m = S.strangerMem.find(x => x.card === cardId);
    if (m) m.notMaybe.push(pid);
    toast('בסדר. הוא נשאר ברשימת הלא מוכרים');
  }
  if (S.view === 'people') await renderPeople();
  else if (S.view === 'stranger') await (yes ? go('people') : renderStranger());
}

const shortDay = iso => new Date(iso).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric' });

async function renderStranger() {
  await refreshGallery();
  const card = (await S.store.strangerCards()).find(c => c.card === S.cardId);
  if (!card) return go('people');
  S.strangerIds = card.ids;
  const maybeName = card.maybe !== null ? (await S.store.person(card.maybe))?.name || null : null;
  $('stMaybe').hidden = !maybeName;
  if (maybeName) $('stMaybeText').textContent = `אולי זה ${maybeName}?`;
  $('stShotsTitle').textContent = card.ids.length === 1 ? 'התמונה שלו' : `כל התמונות שלו (${card.ids.length})`;
  const face = await eventFace(card.cover, 0.4, 240);
  $('stFace').src = face ? blobUrl(await toJpeg(face, 0.85)) : '';
  $('stInfo').textContent = `נראה לראשונה ב-${fmt(card.first)}. אם לא רושמים אותו, הוא יימחק לבד אחרי ${S.settings.retention} ימים.`;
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

$('stYes').onclick = () => answerMaybe(S.cardId, true);
$('stNo').onclick = () => answerMaybe(S.cardId, false);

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
    if (!(await learnFromEvents(pid, ids.slice(0, LEARN.maxPick)))) return;
    if (ids.length > LEARN.maxPick) await S.store.assignEvents(ids.slice(LEARN.maxPick), pid);
    forgetCard(S.cardId);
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
  forgetCard(S.cardId);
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
  if (st.blurry) parts.push(st.blurry === 1 ? 'תמונה אחת מטושטשת מדי ללימוד' : `${st.blurry} תמונות מטושטשות מדי ללימוד`);
  if (st.others) parts.push('פנים של אדם שכבר רשום בשם אחר לא נלמדו');
  if (st.newUnknown) parts.push(st.newUnknown === 1 ? 'אדם אחר מהתמונה נוסף ל"לא מוכרים", ויש לו דף משלו בדף "אנשים"'
    : `${st.newUnknown} אנשים אחרים מהתמונות נוספו ל"לא מוכרים", לכל אחד דף משלו בדף "אנשים"`);
  if (st.unresolved) parts.push(`דילגתי על ${st.unresolved === 1 ? 'תמונה קבוצתית אחת' : st.unresolved + ' תמונות קבוצתיות'}`);
  return parts.join('. ');
}

async function readUpload(kind, files, { existing, selfPid, limit, name, busyEl, pickEl }) {
  const stats = { noFace: 0, small: 0, unreadable: 0, skipped: 0, badVideo: false, odd: 0, others: 0,
                  blurry: 0, allKnown: 0, unresolved: 0, noneOfThem: 0, newUnknown: 0 };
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
  stats.newUnknown = (await saveUnknownFaces(unknowns, 'הוספת "לא מוכרים" מתמונה קבוצתית')).fresh;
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
    if (S.enroll.vecs.length >= ENROLL.max) { msg($('e3Msg'), `יש כבר ${ENROLL.max} תמונות. אפשר ללחוץ "שמירה"`, true); return false; }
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
    const tail = left <= 0 ? ' אפשר ללחוץ "שמירה", או להוסיף עוד.'
      : ` צריך עוד ${left === 1 ? 'תמונה אחת' : left}${kind === 'snap' ? ', מזווית קצת אחרת' : ''}.`;
    msg($('e3Msg'), `${head}${report ? ' ' + report + '.' : ''}${tail}`, keep.length > 0);
  },
});

bindUpload('p', {
  ready() {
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
    await ensurePhoto(pid, () => dataUrlBlob(keep[0].thumb));
    await renderPerson();
    msg($('pUpMsg'), `${taken(keep.length)}. מעכשיו המערכת תזהה את ${name}.${report ? ' ' + report + '.' : ''}`, true);
  },
});

// ---------- אנשים ----------
async function renderPeople() {
  const persons = await S.store.listPersons();
  $('peopleList').innerHTML = persons.length ? `<div class="list">${persons.map(p => `
    <div class="item">${avatar(p.id, p.name)}<div class="grow"><div class="who">${esc(p.name)}</div>
      <div class="muted">${p.samples ? 'מזוהה' : '<span class="bad">ממתין – עוד לא מזוהה</span>'}</div></div>
      <button class="ghost" data-person="${p.id}">פתיחה</button></div>`).join('')}</div>`
    : '<p class="muted">אין עדיין. לוחצים "+ רישום אדם".</p>';
  $('strMsg').textContent = '';
  await loadAvatars($('peopleList'));
  await renderStrangers();
}

async function renderPerson() {
  const p = await S.store.person(S.personId);
  if (!p) return go('people');
  nameCache.set(p.id, p.name);
  $('pName').textContent = p.name;
  const url = await photoUrl(p.id);
  $('pPhoto').hidden = !url;
  if (url) $('pPhoto').src = url;
  const parts = [];
  if (p.sources.enroll) parts.push(`${p.sources.enroll} מהרישום`);
  if (p.sources.camera) parts.push(`${p.sources.camera} מהמצלמה`);
  if (p.sources.upload) parts.push(`${p.sources.upload} מתמונות או סרטון`);
  if (p.sources.auto) parts.push(`${p.sources.auto} שהמערכת למדה לבד`);
  $('pInfo').textContent = `מספר רישום ${p.id}. נרשם ב-${fmt(p.approved_at)}.`
    + (p.samples ? ` ${p.samples} דוגמאות פנים שמורות (מספרים בלבד, בלי תמונות): ${parts.join(' · ')}.` : '');
  $('pStatus').className = 'flash ' + (p.samples ? 'ok' : 'error');
  $('pStatus').textContent = p.samples
    ? `המערכת מזהה את ${p.name}.`
    : `עוד לא מזוהה. כש${p.name} יעבור מול המצלמה, הוא יופיע ב"לא מוכרים" בדף האנשים: לוחצים עליו ← "זה מישהו רשום" ← ${p.name}. או מוסיפים כאן תמונה שלו.`;
  $('pReset').hidden = !p.samples;
  $('pPhotos').textContent = `תמונות של ${p.name} מהגלריה`;
  $('pUpMsg').textContent = '';
  $('pConsent').textContent = p.consent;
  $('pSignature').src = p.signature;
}

class LearnError extends Error {}

// compareOnly: רק להשוואה בין תמונות. ללימוד צריך פנים ברורות
async function embedEvent(id, compareOnly = false) {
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
  const faces = await S.engine.detect(c, 0.3);   // מחפשים את הפנים שכבר סומנו, גם אם מטושטשות
  let best = null, bestIou = 0;
  for (const f of faces) { const v = iou(f.box, ev.box); if (v > bestIou) { bestIou = v; best = f; } }
  if (!best || bestIou < 0.3) throw new LearnError('באחת התמונות לא נמצאו פנים ברורות. כדאי לבחור תמונה אחרת');
  if (Math.min(best.box[2], best.box[3]) < LEARN.minFace) throw new LearnError('באחת התמונות הפנים קטנות מדי');
  if (!compareOnly && sharpness(c, best.box) < SHARP_MIN) throw new LearnError('התמונה מטושטשת מדי, ואי אפשר ללמוד ממנה. צריך תמונה ברורה יותר');
  return S.engine.embed(c, best);
}

// מלמד את המערכת את הפנים של אדם רשום מתוך תמונות שהאחראי סימן
// כשיש ספק, המערכת לא חוסמת אלא שואלת: להוסיף בכל זאת, או להתחיל את האדם מחדש מהתמונות האלה.
// מחזיר false אם בוטל
async function learnFromEvents(pid, ids, fromQuestion = false) {
  ids = [...new Set(ids)];
  if (!ids.length) throw new LearnError('צריך לסמן לפחות תמונה אחת');
  if (ids.length > LEARN.maxPick) throw new LearnError(`אפשר לסמן עד ${LEARN.maxPick} תמונות בכל פעם`);
  const vecs = [];
  let bad = null;
  for (const id of ids) {   // תמונה לא טובה מדלגים עליה, כל עוד יש לפחות אחת טובה
    try { vecs.push(await embedEvent(id)); }
    catch (err) { if (!(err instanceof LearnError)) throw err; bad = err; }
  }
  if (!vecs.length) throw bad;
  const th = S.settings.threshold;
  // כל שתי תמונות שסומנו צריכות "לזהות" זו את זו כאותו אדם
  const doubts = [];
  if (vecs.some((v, i) => vecs.some((w, j) => j > i && dot(v, w) < th))) doubts.push('התמונות בריבוע הזה לא נראות כולן של אותו אדם.');
  const mean = normalize(vecs.reduce((acc, v) => acc.map((x, i) => x + v[i]), new Float32Array(128)));
  const existing = await S.store.embeddingsOf(pid);
  if (existing.length && !fromQuestion) {
    const em = normalize(existing.reduce((acc, v) => acc.map((x, i) => x + v[i]), new Float32Array(128)));
    if (dot(em, mean) < ENROLL.samePerson) doubts.push('הפנים כאן לא דומות למה שהמערכת כבר למדה עליו/ה.');
  }
  await refreshGallery();
  const other = S.gallery.best(mean, th);
  if (other.pid !== null && other.pid !== pid) doubts.push(`הפנים דומות יותר ל${other.name}, שכבר רשום/ה.`);
  if (doubts.length) {
    const name = await personName(pid);
    const restart = existing.length > 0;
    const answer = await ask(`${doubts.join(' ')} מה לעשות?${restart
      ? ' "להתחיל מחדש" מוחק את הפנים שנלמדו קודם ולומד רק מכאן. השם והחתימה נשארים.' : ''}`,
      `זה ${name}, להוסיף בכל זאת`, restart ? `להתחיל את ${name} מחדש` : '');
    if (!answer) return false;
    if (answer === 'alt') { await S.store.resetFaces(pid); forgetPhotos(pid); }
    await S.store.audit('שיוך למרות אזהרת דמיון', `מספר רישום ${pid}`);
  }
  await S.store.addEmbeddings(pid, vecs, SOURCE.CAMERA, ADMIN);
  await ensurePhoto(pid, async () => { const c = await eventFace(ids[0], 0.35, 160); return c && toJpeg(c, 0.85); });
  await S.store.assignEvents(ids, pid);
  return vecs.length;
}

$('pReset').onclick = async () => {
  const pid = S.personId, name = await personName(pid);
  if (!(await ask(`למחוק את כל מה שהמערכת למדה על הפנים של ${name} ולהתחיל מחדש? השם והחתימה נשארים.`, 'להתחיל מחדש'))) return;
  await S.store.resetFaces(pid);
  forgetPhotos(pid);
  await refreshGallery();
  toast(`הזיהוי של ${name} אופס. עכשיו מוסיפים תמונות חדשות`);
  await renderPerson();
};

$('pDelete').onclick = async () => {
  const name = await personName(S.personId);
  if (!(await ask(`למחוק את ${name} וכל המידע שלו? אי אפשר לבטל את זה.`, 'מחיקה'))) return;
  await S.store.deletePerson(S.personId);
  nameCache.delete(S.personId);
  forgetPhotos(S.personId);
  toast(`מספר רישום ${S.personId} נמחק עם כל המידע שלו`);
  go('people');
};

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
  const audit = await S.store.listAudit(100);
  $('auditList').innerHTML = `<div class="list">${audit.map(a => `<div class="item"><div class="grow">
    <div class="who">${esc(a.action)}</div><div class="muted">${esc(fmt(a.ts))}${a.details ? ' · ' + esc(a.details) : ''}</div></div></div>`).join('')}</div>`;
}

$('deleteStrangers').onclick = async () => {
  const ids = (await S.store.listEvents(1e6)).map(e => e.id);
  if (!ids.length) return toast('אין מה למחוק');
  if (!(await ask('למחוק את כל הלא מוכרים ואת רשימת "נראו לאחרונה"? האנשים הרשומים נשארים. אי אפשר לבטל את זה.', 'מחיקה'))) return;
  await S.store.deleteEvents(ids);
  S.strangerMem = [];
  updateStrangerBadge(0);
  toast('נמחק');
};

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
