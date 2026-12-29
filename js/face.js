// זיהוי פנים בתוך הדפדפן: מציאת פנים (YuNet) והפיכתן ל"חתימת פנים" (SFace).
// אותם מודלים כמו בגרסת המחשב. הכול רץ על הטלפון עצמו – שום תמונה לא יוצאת ממנו.
/* global ort */

const DET_SIZE = 640;          // המודל מקבל תמונה ריבועית של 640x640
const SCORE_MIN = 0.8;         // ביטחון מינימלי שזה באמת פנים (מצלמה חיה)
const FINE = { score: 0.5, sure: 0.75, confirm: 0.7, minSide: 20, maxLooks: 30, tile: 800, overlap: 0.25 };   // תמונות: גם פנים קטנות ומטושטשות
const NMS_IOU = 0.3;
const STRIDES = [8, 16, 32];
// נקודות היעד של עיניים, אף ושני צדי הפה בתמונת פנים מיושרת של 112x112 (כמו ב-OpenCV)
const TEMPLATE = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366],
                  [41.5493, 92.3655], [70.7299, 92.2041]];

async function fetchWithProgress(url, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`לא הצלחתי לטעון ${url}`);
  const total = +res.headers.get('Content-Length') || 0;
  if (!res.body || !onBytes) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    onBytes(value.length, total);
  }
  const out = new Uint8Array(got);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export function normalize(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) + 1e-9;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

export function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export function iou(a, b) {
  const ix = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
  const inter = ix * iy;
  const union = a[2] * a[3] + b[2] * b[3] - inter;
  return union > 0 ? inter / union : 0;
}

// כמה פרטים יש בפנים (חדות), בגודל אחיד. מתחת ל-SHARP_MIN הפנים מטושטשות מדי והחתימה שלהן לא אמינה
export const SHARP_MIN = 7;
export function sharpness(source, box) {
  const N = 112, k = document.createElement('canvas');
  k.width = k.height = N;
  const x = k.getContext('2d', { willReadFrequently: true });
  x.drawImage(source, box[0], box[1], box[2], box[3], 0, 0, N, N);
  const d = x.getImageData(0, 0, N, N).data, g = new Float32Array(N * N);
  let mean = 0, contrast = 0, detail = 0;
  for (let i = 0; i < g.length; i++) { g[i] = 0.3 * d[4 * i] + 0.59 * d[4 * i + 1] + 0.11 * d[4 * i + 2]; mean += g[i]; }
  mean /= g.length;
  for (const v of g) contrast += (v - mean) ** 2;
  for (let y = 2; y < N - 2; y++) for (let c = 2; c < N - 2; c++) {
    const i = y * N + c;
    detail += (4 * g[i] - g[i - 2] - g[i + 2] - g[i - 2 * N] - g[i + 2 * N]) ** 2;
  }
  return 1000 * detail / (contrast + 1);
}

// כמה מהמסגרת הקטנה נמצא בתוך השנייה (0–1)
function inside(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / Math.max(1, Math.min(a[2] * a[3], b[2] * b[3]));
}

function nms(faces) {
  faces.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const f of faces) if (keep.every(k => iou(k.box, f.box) < NMS_IOU)) keep.push(f);
  return keep;
}

// התאמה (הזזה, סיבוב, שינוי גודל) שמעבירה את 5 הנקודות של הפנים לנקודות היעד
function similarity(src) {
  const n = src.length;
  let sx = 0, sy = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { sx += src[i][0]; sy += src[i][1]; dx += TEMPLATE[i][0]; dy += TEMPLATE[i][1]; }
  sx /= n; sy /= n; dx /= n; dy /= n;
  let a = 0, b = 0, pp = 0;
  for (let i = 0; i < n; i++) {
    const px = src[i][0] - sx, py = src[i][1] - sy;
    const qx = TEMPLATE[i][0] - dx, qy = TEMPLATE[i][1] - dy;
    a += px * qx + py * qy;
    b += px * qy - py * qx;
    pp += px * px + py * py;
  }
  const r = Math.hypot(a, b) || 1e-9;
  const s = r / (pp || 1e-9);
  const cos = a / r, sin = b / r;
  const m00 = s * cos, m01 = -s * sin, m10 = s * sin, m11 = s * cos;
  return { m00, m01, m10, m11, tx: dx - (m00 * sx + m01 * sy), ty: dy - (m10 * sx + m11 * sy) };
}

export class FaceEngine {
  static async load(onProgress) {
    ort.env.wasm.wasmPaths = new URL('vendor/', document.baseURI).href;
    ort.env.wasm.numThreads = 1;   // בלי תהליכים מקבילים – עובד בכל דפדפן
    const sizes = { det: 232589, rec: 9890922, wasm: 14848852 };
    let got = 0;
    const total = sizes.det + sizes.rec + sizes.wasm;
    const tick = n => { got += n; onProgress?.(Math.min(got, total), total); };
    const [det, rec] = await Promise.all([
      fetchWithProgress('models/yunet.onnx', tick),
      fetchWithProgress('models/sface.onnx', tick),
    ]);
    const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    const detector = await ort.InferenceSession.create(det, opts);
    tick(sizes.wasm);
    const recognizer = await ort.InferenceSession.create(rec, opts);
    return new FaceEngine(detector, recognizer);
  }

  constructor(detector, recognizer) {
    this.detector = detector;
    this.recognizer = recognizer;
    this.detCanvas = document.createElement('canvas');
    this.detCanvas.width = this.detCanvas.height = DET_SIZE;
    this.detCtx = this.detCanvas.getContext('2d', { willReadFrequently: true });
    this.cropCanvas = document.createElement('canvas');
    this.cropCanvas.width = this.cropCanvas.height = 112;
    this.cropCtx = this.cropCanvas.getContext('2d', { willReadFrequently: true });
    this.busy = Promise.resolve();
  }

  // כל עבודה עם המודלים עוברת בתור, אחת אחרי השנייה
  _queue(fn) {
    const run = this.busy.then(fn, fn);
    this.busy = run.catch(() => {});
    return run;
  }

  // source: canvas עם התמונה. מחזיר רשימת פנים: {box:[x,y,w,h], score, kps:[[x,y]x5]}
  detect(source, minScore = SCORE_MIN) {
    return this._queue(async () => {
      const W = source.width, H = source.height;
      const scale = DET_SIZE / Math.max(W, H);
      const ctx = this.detCtx;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, DET_SIZE, DET_SIZE);
      ctx.drawImage(source, 0, 0, W * scale, H * scale);
      const px = ctx.getImageData(0, 0, DET_SIZE, DET_SIZE).data;
      const plane = DET_SIZE * DET_SIZE;
      const input = new Float32Array(3 * plane);
      for (let i = 0, j = 0; i < plane; i++, j += 4) {   // סדר צבעים BGR, כמו ב-OpenCV
        input[i] = px[j + 2];
        input[plane + i] = px[j + 1];
        input[2 * plane + i] = px[j];
      }
      const out = await this.detector.run({ input: new ort.Tensor('float32', input, [1, 3, DET_SIZE, DET_SIZE]) });
      const faces = [];
      for (const s of STRIDES) {
        const cols = DET_SIZE / s;
        const cls = out[`cls_${s}`].data, obj = out[`obj_${s}`].data;
        const bbox = out[`bbox_${s}`].data, kps = out[`kps_${s}`].data;
        for (let idx = 0; idx < cls.length; idx++) {
          const score = Math.sqrt(Math.min(Math.max(cls[idx], 0), 1) * Math.min(Math.max(obj[idx], 0), 1));
          if (score < minScore) continue;
          const r = Math.floor(idx / cols), c = idx % cols;
          const cx = (c + bbox[idx * 4]) * s, cy = (r + bbox[idx * 4 + 1]) * s;
          const w = Math.exp(bbox[idx * 4 + 2]) * s, h = Math.exp(bbox[idx * 4 + 3]) * s;
          const pts = [];
          for (let n = 0; n < 5; n++) {
            pts.push([(kps[idx * 10 + 2 * n] + c) * s / scale, (kps[idx * 10 + 2 * n + 1] + r) * s / scale]);
          }
          faces.push({ box: [(cx - w / 2) / scale, (cy - h / 2) / scale, w / scale, h / scale], score, kps: pts });
        }
      }
      return nms(faces).map(f => ({ ...f, box: f.box.map(Math.round) }));
    });
  }

  // מבט שני: מגדילים את האזור ב-3 מרחקים. פנים אמיתיות נמצאות שוב לפחות בשניים מהם; חפצים כמעט אף פעם
  async confirm(source, [x, y, w, h]) {
    const c = document.createElement('canvas'), N = 320;
    c.width = c.height = N;
    const ctx = c.getContext('2d');
    let yes = 0;
    for (const k of [2, 3, 5]) {
      const z = Math.max(w, h) * k, s = N / z;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, N, N);
      ctx.drawImage(source, x + w / 2 - z / 2, y + h / 2 - z / 2, z, z, 0, 0, N, N);
      const want = [(N - w * s) / 2, (N - h * s) / 2, w * s, h * s];
      if ((await this.detect(c, FINE.confirm)).some(f => iou(f.box, want) > 0.4)) yes++;
    }
    return yes >= 2;
  }

  // חיפוש יסודי לתמונות: כל התמונה, ואחר כך חלקים חופפים בגודל מלא – כדי למצוא גם פנים קטנות ורחוקות.
  // סף ביטחון נמוך יותר, כדי למצוא גם פנים מטושטשות או קצת מהצד
  async detectFine(source, minScore = FINE.score) {
    const W = source.width, H = source.height, T = FINE.tile;
    const all = await this.detect(source, minScore);
    if (Math.max(W, H) > T * 1.2) {
      const step = Math.round(T * (1 - FINE.overlap));
      const starts = n => { const out = []; for (let v = 0; ; v += step) { out.push(Math.max(0, Math.min(v, n - T))); if (v + T >= n) break; } return [...new Set(out)]; };
      const c = document.createElement('canvas');
      c.width = c.height = T;
      const cx = c.getContext('2d');
      for (const y0 of starts(H)) for (const x0 of starts(W)) {
        cx.fillStyle = '#000';
        cx.fillRect(0, 0, T, T);
        cx.drawImage(source, x0, y0, T, T, 0, 0, T, T);
        for (const f of await this.detect(c, minScore)) {
          const [x, y, w, h] = f.box;
          // פנים שנחתכו בקצה של החלק נמצאות שלמות בחלק אחר
          const edge = (x < 3 && x0 > 0) || (y < 3 && y0 > 0) || (x + w > T - 3 && x0 + T < W) || (y + h > T - 3 && y0 + T < H);
          if (edge) continue;
          all.push({ ...f, box: [x + x0, y + y0, w, h], kps: f.kps.map(([a, b]) => [a + x0, b + y0]) });
        }
      }
    }
    // מאחדים פנים שנמצאו פעמיים
    all.sort((a, b) => b.score - a.score);
    const keep = [];
    for (const f of all) {
      const most = f.score < FINE.sure ? 0.15 : 0.6;   // מסגרת לא בטוחה שנוגעת בפנים ברורות היא כמעט תמיד טעות
      if (keep.every(k => iou(k.box, f.box) < NMS_IOU && inside(f.box, k.box) < most)) keep.push(f);
    }
    // מי שלא בטוח נבדק שוב מקרוב, כדי שחפצים לא ייחשבו לפנים
    const out = [];
    let looks = 0;   // בתמונת קהל יש מאות נקודות זעירות: לא בודקים אותן שוב, ומגבילים את מספר הבדיקות
    for (const f of keep) {
      if (f.score >= SCORE_MIN) out.push(f);
      else if (Math.min(f.box[2], f.box[3]) >= FINE.minSide && looks++ < FINE.maxLooks && await this.confirm(source, f.box)) out.push(f);
    }
    return out;
  }

  // חתימת פנים: 128 מספרים, מנורמלים. מושווים בעזרת dot (דמיון בין 1- ל-1)
  embed(source, face) {
    return this._queue(async () => {
      const m = similarity(face.kps);
      const ctx = this.cropCtx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, 112, 112);
      ctx.setTransform(m.m00, m.m10, m.m01, m.m11, m.tx, m.ty);
      ctx.drawImage(source, 0, 0);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const px = ctx.getImageData(0, 0, 112, 112).data;
      const plane = 112 * 112;
      const input = new Float32Array(3 * plane);
      for (let i = 0, j = 0; i < plane; i++, j += 4) {   // סדר צבעים RGB
        input[i] = px[j];
        input[plane + i] = px[j + 1];
        input[2 * plane + i] = px[j + 2];
      }
      const out = await this.recognizer.run({ data: new ort.Tensor('float32', input, [1, 3, 112, 112]) });
      return normalize(out[this.recognizer.outputNames[0]].data);
    });
  }
}

// רשימת האנשים הרשומים בזיכרון, להשוואה מהירה
export class Gallery {
  constructor(entries = []) {
    this.entries = entries;            // [{pid, name, vec}]
    this.names = new Map(entries.map(e => [e.pid, e.name]));
  }
  get size() { return this.entries.length; }
  closest(vec) {
    let best = { pid: null, name: null, score: 0 };
    let top = -2;
    for (const e of this.entries) {
      const s = dot(e.vec, vec);
      if (s > top) { top = s; best = { pid: e.pid, name: e.name, score: s }; }
    }
    return best;
  }
  best(vec, threshold) {
    const c = this.closest(vec);
    return c.pid !== null && c.score >= threshold ? c : { pid: null, name: null, score: c.score };
  }
  runnerUp(vec, exclude) {
    let top = 0;
    for (const e of this.entries) if (e.pid !== exclude) top = Math.max(top, dot(e.vec, vec));
    return top;
  }
}
