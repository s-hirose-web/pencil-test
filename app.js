// Apple Pencil 書き心地テスト（最小の検証用）
//  - 見本の図面を表示し、ペンで書き込む
//  - ペン：書く ／ 指1本：動かす ／ 指2本：拡大縮小（「指でも書く」をオンにすると指1本でも書く）
//  - PC では：マウスの左で書く ／ ホイールで拡大縮小 ／ 右ボタン・中ボタンのドラッグで動かす
//  - 書いた線は「図面の上の座標の並び」として持つ（画像を塗りつぶさない）。保存はしない（再読み込みで消える）
//  - 外部との通信はしない

const PLAN_W = 3200, PLAN_H = 2200;          // 見本の図面の大きさ（図面の座標の単位）
const MIN_SCALE = 0.1, MAX_SCALE = 8;

const canvas = document.getElementById('board');
const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
const info = document.getElementById('info');
const $ = (id) => document.getElementById(id);

// ---- 状態 ----
let dpr = 1, cssW = 0, cssH = 0;
const view = { s: 1, tx: 0, ty: 0 };          // 画面上の位置 = 図面の座標 × s + t
let plan = null;                              // 図面を描いておいた画像（一度だけ作る）
let strokes = [];                             // { color, width, pts: [{x, y, p}] }
const undoStack = [], redoStack = [];
const tool = { color: '#111111', width: 3, eraser: false };

let drawing = null;                           // 書いている最中：{ id, stroke | erased }
const touches = new Map();                    // 画面に触れている指：id → {x, y}
let gesture = null;                           // 指で動かしている最中の基準
let mousePan = null;

// ---- 書き心地の計測（左下に出す） ----
const stat = { type: '-', pressure: 0, tilt: '-', rate: 0, coalesced: 'getCoalescedEvents' in PointerEvent.prototype };
let rateCount = 0, rateStart = 0, infoTimer = 0;

// ---- 座標の変換 ----
const toPlan = (x, y) => ({ x: (x - view.tx) / view.s, y: (y - view.ty) / view.s });
const toolbarH = () => $('toolbar').getBoundingClientRect().height;

// ================= 描画 =================
// 板の見た目の大きさと、中の描画の大きさを、実際に見えている画面にぴったり合わせる
// （ずれると、描いた線がペン先からずれて表示される）
function resize() {
  const w = document.documentElement.clientWidth, h = document.documentElement.clientHeight;
  const d = window.devicePixelRatio || 1;
  if (w === cssW && h === cssH && d === dpr) return;
  dpr = d; cssW = w; cssH = h;
  canvas.style.width = `${cssW}px`; canvas.style.height = `${cssH}px`;
  canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
  renderNow();
}

function fit() {
  const top = toolbarH() + 8, availH = cssH - top - 8;
  view.s = Math.min(cssW / PLAN_W, availH / PLAN_H) * 0.96;
  view.tx = (cssW - PLAN_W * view.s) / 2;
  view.ty = top + (availH - PLAN_H * view.s) / 2;
  render();
}

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderNow(); });
}

function renderNow() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#e9ecef';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  applyView();
  if (plan) ctx.drawImage(plan, 0, 0, PLAN_W, PLAN_H);
  for (const s of strokes) drawStroke(s);
  if (drawing?.stroke) drawStroke(drawing.stroke);
  showInfo();
}

function applyView() { ctx.setTransform(dpr * view.s, 0, 0, dpr * view.s, dpr * view.tx, dpr * view.ty); }

const lineWidth = (stroke, p) => stroke.width * (stroke.pressure ? 0.25 + 1.5 * p : 1);

function drawStroke(s) {
  const pts = s.pts;
  ctx.strokeStyle = ctx.fillStyle = s.color;
  ctx.lineCap = ctx.lineJoin = 'round';
  if (pts.length === 1) { // 点を打っただけ
    ctx.beginPath(); ctx.arc(pts[0].x, pts[0].y, lineWidth(s, pts[0].p) / 2, 0, Math.PI * 2); ctx.fill();
    return;
  }
  for (let i = 1; i < pts.length; i++) drawSegment(s, pts[i - 1], pts[i]);
}

function drawSegment(s, a, b) {
  ctx.lineWidth = lineWidth(s, (a.p + b.p) / 2);
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
}

// ================= 入力 =================
const isDrawPointer = (e) =>
  e.pointerType === 'pen' || (e.pointerType === 'mouse' && e.button === 0) || (e.pointerType === 'touch' && $('finger').checked && touches.size === 0);

const pressureOf = (e) => (e.pointerType === 'pen' ? e.pressure : 0.5);

canvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (drawing) return; // 書いている最中のほかの触れ（手のひらなど）は無視
  if (isDrawPointer(e)) {
    canvas.setPointerCapture(e.pointerId);
    gesture = null; // ペンを置いたら、指の操作は止める
    const pt = { ...toPlan(e.clientX, e.clientY), p: pressureOf(e) };
    if (tool.eraser) {
      drawing = { id: e.pointerId, erased: [], before: strokes };
      eraseAt(pt);
    } else {
      drawing = { id: e.pointerId, stroke: { color: tool.color, width: tool.width / view.s, pressure: $('pressure').checked, pts: [pt] } };
      applyView(); drawStroke(drawing.stroke);
    }
    rateCount = 0; rateStart = e.timeStamp;
    record(e);
    return;
  }
  if (e.pointerType === 'mouse') { // 右・中ボタン：動かす
    canvas.setPointerCapture(e.pointerId);
    mousePan = { x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty };
    return;
  }
  if (e.pointerType === 'touch') {
    canvas.setPointerCapture(e.pointerId);
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    startGesture();
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (drawing && e.pointerId === drawing.id) {
    const list = e.getCoalescedEvents?.() || [];
    for (const c of list.length ? list : [e]) addPoint(c);
    record(e);
    return;
  }
  if (mousePan && e.pointerType === 'mouse') {
    view.tx = mousePan.tx + e.clientX - mousePan.x;
    view.ty = mousePan.ty + e.clientY - mousePan.y;
    render();
    return;
  }
  if (touches.has(e.pointerId)) {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!drawing) moveGesture();
  }
});

function addPoint(e) {
  const pt = { ...toPlan(e.clientX, e.clientY), p: pressureOf(e) };
  rateCount++;
  if (tool.eraser) { eraseAt(pt); return; }
  const pts = drawing.stroke.pts, last = pts[pts.length - 1];
  if (Math.hypot(pt.x - last.x, pt.y - last.y) * view.s < 0.3) return; // ほぼ同じ位置は捨てる
  pts.push(pt);
  applyView(); drawSegment(drawing.stroke, last, pt); // 足した分だけすぐ描く（遅れを小さく）
}

function endPointer(e) {
  if (drawing && e.pointerId === drawing.id) {
    if (drawing.stroke) commit([...strokes, drawing.stroke]);
    else if (drawing.erased.length) { undoStack.push(drawing.before); redoStack.length = 0; }
    drawing = null;
    updateButtons(); render();
    return;
  }
  if (mousePan && e.pointerType === 'mouse') { mousePan = null; return; }
  if (touches.delete(e.pointerId)) startGesture();
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);

// ---- 指：1本で動かす・2本で拡大縮小 ----
function startGesture() {
  const pts = [...touches.values()];
  if (!pts.length) { gesture = null; return; }
  const c = center(pts);
  gesture = { c, d: pts.length > 1 ? dist(pts) : 0, s: view.s, tx: view.tx, ty: view.ty, n: pts.length };
}
function moveGesture() {
  const pts = [...touches.values()];
  if (!gesture || pts.length !== gesture.n) { startGesture(); return; }
  const c = center(pts);
  let s = gesture.s;
  if (pts.length > 1 && gesture.d > 0) s = clamp(gesture.s * dist(pts) / gesture.d, MIN_SCALE, MAX_SCALE);
  // 触り始めの場所にあった図面の点が、いまの指の位置に来るようにする
  const px = (gesture.c.x - gesture.tx) / gesture.s, py = (gesture.c.y - gesture.ty) / gesture.s;
  view.s = s; view.tx = c.x - px * s; view.ty = c.y - py * s;
  render();
}
const center = (pts) => ({ x: pts.reduce((a, p) => a + p.x, 0) / pts.length, y: pts.reduce((a, p) => a + p.y, 0) / pts.length });
const dist = (pts) => Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---- PC：ホイールで拡大縮小 ----
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const s = clamp(view.s * Math.exp(-e.deltaY * 0.0015), MIN_SCALE, MAX_SCALE);
  const p = toPlan(e.clientX, e.clientY);
  view.s = s; view.tx = e.clientX - p.x * s; view.ty = e.clientY - p.y * s;
  render();
}, { passive: false });

// ---- 消しゴム：触れた線をまるごと消す（前の位置から今の位置までの間も調べる。速く動かしても取りこぼさない） ----
function eraseAt(pt) {
  const r = 12 / view.s; // 画面で半径 12px
  const from = drawing.last || pt;
  drawing.last = pt;
  const keep = strokes.filter((s) => !s.pts.some((q, i) => {
    const a = s.pts[i - 1] || q;
    return segSegDist(from, pt, a, q) < r + lineWidth(s, q.p) / 2;
  }));
  if (keep.length !== strokes.length) {
    drawing.erased.push(...strokes.filter((s) => !keep.includes(s)));
    strokes = keep;
    render();
  }
}
function segDist(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, len = dx * dx + dy * dy;
  const t = len ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len, 0, 1) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
// 線分 ab と線分 cd の近さ（交わっていれば 0）
function segSegDist(a, b, c, d) {
  const cross = (o, p, q) => (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(segDist(a, c, d), segDist(b, c, d), segDist(c, a, b), segDist(d, a, b));
}

// ---- 元に戻す・やり直す ----
function commit(next) { undoStack.push(strokes); redoStack.length = 0; strokes = next; }
function undo() { if (!undoStack.length) return; redoStack.push(strokes); strokes = undoStack.pop(); updateButtons(); render(); }
function redo() { if (!redoStack.length) return; undoStack.push(strokes); strokes = redoStack.pop(); updateButtons(); render(); }
function updateButtons() {
  $('undo').disabled = !undoStack.length;
  $('redo').disabled = !redoStack.length;
  $('clear').disabled = !strokes.length;
}

// ---- 計測の表示 ----
function record(e) {
  stat.type = e.pointerType;
  stat.pressure = e.pressure;
  stat.tilt = e.altitudeAngle != null ? `${Math.round(90 - e.altitudeAngle * 180 / Math.PI)}°` : `${e.tiltX ?? 0}/${e.tiltY ?? 0}`;
  const sec = (e.timeStamp - rateStart) / 1000;
  if (sec > 0.2) stat.rate = Math.round(rateCount / sec);
  if (!infoTimer) infoTimer = setTimeout(() => { infoTimer = 0; showInfo(); }, 100);
}
function showInfo() {
  info.textContent =
    `入力 ${stat.type}  筆圧 ${stat.pressure.toFixed(2)}  傾き ${stat.tilt}\n` +
    `点の数 ${stat.rate}/秒  細かい点の取得 ${stat.coalesced ? 'あり' : 'なし'}  拡大 ${Math.round(view.s * 100)}%  線 ${strokes.length}本\n` +
    `画面 ${cssW}×${cssH}  板 ${Math.round(canvas.getBoundingClientRect().width)}×${Math.round(canvas.getBoundingClientRect().height)}`;
}

// ================= ボタン =================
function pick(groupId, btn) { for (const b of $(groupId).querySelectorAll('button')) b.classList.toggle('on', b === btn); }
$('colors').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  tool.color = b.dataset.color; tool.eraser = false; $('eraser').classList.remove('on'); pick('colors', b);
});
$('widths').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  tool.width = Number(b.dataset.width); pick('widths', b);
});
$('eraser').addEventListener('click', () => { tool.eraser = !tool.eraser; $('eraser').classList.toggle('on', tool.eraser); });
$('undo').addEventListener('click', undo);
$('redo').addEventListener('click', redo);
$('clear').addEventListener('click', () => { if (strokes.length && confirm('書いた線を全部消しますか？（「元に戻す」で戻せます）')) { commit([]); updateButtons(); render(); } });
$('fit').addEventListener('click', fit);
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
});

// ---- Safari の標準の動き（スクロール・拡大・拡大鏡・メニュー）を止める ----
for (const t of ['touchstart', 'touchmove']) canvas.addEventListener(t, (e) => e.preventDefault(), { passive: false });
for (const t of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(t, (e) => e.preventDefault());
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('dblclick', (e) => e.preventDefault());

// ================= 開始 =================
async function loadPlan() {
  const img = new Image();
  img.src = './sample-plan.svg';
  await img.decode();
  const c = document.createElement('canvas');
  c.width = PLAN_W; c.height = PLAN_H;
  c.getContext('2d').drawImage(img, 0, 0, PLAN_W, PLAN_H);
  return c;
}

// 画面の回転・アドレスバーの出入りなどで大きさが変わったら合わせ直す
window.addEventListener('resize', resize);
window.visualViewport?.addEventListener('resize', resize);
window.addEventListener('orientationchange', () => setTimeout(resize, 300));
resize();
updateButtons();
fit();
loadPlan()
  .then((c) => { plan = c; render(); })
  .catch((e) => { info.textContent = `図面を読み込めませんでした：${e.message || e}`; });
