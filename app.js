'use strict';

/**
 * 撕 — 把一张图撕成碎片，再拼回去。
 * 最小形态：正方形图、无旋转、无计时。纯静态，file:// 直接打开就能玩。
 *
 * 碎片不是多边形，是像素掩码（Uint8Array）。撕的动作 = 沿划线生成一条带锯齿的
 * 「割缝掩码」，再对每片做连通域切分。这样任意形状的划线都能撕，不用求交。
 */
(() => {
  // ---------------------------------------------------------------- 常量

  const BS = 640;                             // 拼图板边长，同时也是图片分辨率
  const SNAP_MIN_PX = 22;                     // 吸附半径在屏幕上至少这么多 CSS 像素，手指才够得着
  const MIN_AREA = 700;                       // 小于这个像素数不算一片
  const MAX_PIECES = 40;
  const TARGET = 16;
  const CUT_W = 3;                            // 割缝宽度，太细会漏连
  const EXTEND = 48;                          // 划线两头各延长一点，划到一半也算撕透

  // 手指会把落点挡住：触摸拖拽时把碎片抬到手指上方。鼠标不抬，鼠标看得见指针。
  const LIFT_MIN_PX = 56;                     // 至少抬这么多，手指不盖住碎片
  const LIFT_MAX_PX = 140;                    // 最多抬这么多，大碎片抬太远反而不好对位
  const LIFT_GAP_PX = 24;                     // 理想情况：手指落在碎片下沿再往下一指宽
  const LIFT_MS = 160;                        // 抬起动画时长，瞬移会吓一跳
  const DRAG_START_PX = 6;                    // 手指挪动超过这么多才抬，轻点一下碎片不该跳走

  // 两种版式，逻辑像素。BS 固定 640，板子和托盘谁在左谁在上由屏幕形状决定。
  //   land：板在左、托盘在右（宽屏）
  //   port：板在上、托盘在下（竖屏手机）
  const LAYOUTS = {
    land: { W: 1500, H: 820, BX: 40, BY: 90, TRAY: { x: 740, y: 90, w: 720, h: 690 } },
    port: { W: 720, H: 1500, BX: 40, BY: 40, TRAY: { x: 40, y: 720, w: 640, h: 740 } },
  };

  // 当前版式（resize() 里挑），下面这些都跟着它变
  let LAYOUT = 'land';
  let W = LAYOUTS.land.W, H = LAYOUTS.land.H;   // 逻辑画布
  let BX = LAYOUTS.land.BX, BY = LAYOUTS.land.BY; // 拼图板位置
  let TRAY = LAYOUTS.land.TRAY;
  let scale = 1;                              // 逻辑像素 → CSS 像素
  let snap = 26;                              // 吸附半径（逻辑像素）

  const HINTS = {
    tear: '在图上划一道，把纸撕开。划得越多，碎片越多。',
    play: { land: '把碎片拖回左边。位置对了会自己吸住。', port: '把碎片拖回上面的板子。位置对了会自己吸住。' },
    done: '拼回来了。',
  };

  const $ = (s) => document.querySelector(s);
  const cv = $('#cv');
  const g = cv.getContext('2d');
  let dpr = 1;

  // ---------------------------------------------------------------- 状态

  const S = {
    phase: 'tear',      // tear | play | done
    src: null,          // ImageData，BS×BS 的原图
    imgCv: null,        // 同一张图的 canvas，画参考图用
    pieces: [],         // 数组顺序 = 叠放顺序，后面的在上面
    stroke: [],         // 正在划的这一道（图片坐标）
    strokeSeed: 0,
    drag: null,         // { piece, dx, dy }
    ghost: false,       // 是否按着「看原图」
    locked: 0,
    dirty: true,
  };

  const tweens = new Map();

  // ---------------------------------------------------------------- 小工具

  const rand32 = () => (Math.random() * 4294967296) >>> 0;

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  let toastTimer = null;
  function toast(msg, ms = 2200) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, ms);
  }

  const dirty = () => {
    S.dirty = true;
  };

  function toLogical(e) {
    const r = cv.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) * W) / r.width,
      y: ((e.clientY - r.top) * H) / r.height,
    };
  }

  const toImg = (p) => ({ x: p.x - BX, y: p.y - BY });

  // ---------------------------------------------------------------- 声音

  let ac = null;
  let muted = false;

  function audio() {
    if (!ac) {
      const C = window.AudioContext || window.webkitAudioContext;
      if (C) ac = new C();
    }
    if (ac && ac.state === 'suspended') ac.resume().catch(() => {});
    return ac;
  }

  /** 一段带通噪声，撕纸声 */
  function sndTear() {
    const a = muted ? null : audio();
    if (!a) return;
    const ms = 190;
    const n = Math.floor((a.sampleRate * ms) / 1000);
    const buf = a.createBuffer(1, n, a.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < n; i++) {
      d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 1.5);
    }
    const src = a.createBufferSource();
    src.buffer = buf;
    const bp = a.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1500 + Math.random() * 900;
    bp.Q.value = 0.7;
    const gn = a.createGain();
    gn.gain.value = 0.5;
    src.connect(bp).connect(gn).connect(a.destination);
    src.start();
  }

  /** 一声短促的「咔」，吸住 */
  function sndSnap() {
    const a = muted ? null : audio();
    if (!a) return;
    const t = a.currentTime;
    const o = a.createOscillator();
    o.type = 'triangle';
    o.frequency.setValueAtTime(720, t);
    o.frequency.exponentialRampToValueAtTime(420, t + 0.07);
    const gn = a.createGain();
    gn.gain.setValueAtTime(0.22, t);
    gn.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
    o.connect(gn).connect(a.destination);
    o.start(t);
    o.stop(t + 0.1);
  }

  // ---------------------------------------------------------------- 碎片

  /** 由掩码生成一片：算包围盒、质心，并把它渲染成自己的小 canvas */
  function makePiece(mask) {
    let x0 = BS, y0 = BS, x1 = -1, y1 = -1, area = 0, sx = 0, sy = 0;
    for (let y = 0; y < BS; y++) {
      const row = y * BS;
      for (let x = 0; x < BS; x++) {
        if (!mask[row + x]) continue;
        area++;
        sx += x;
        sy += y;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    const inM = (x, y) => x >= 0 && y >= 0 && x < BS && y < BS && mask[y * BS + x] === 1;

    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const cg = c.getContext('2d');
    const out = cg.createImageData(w, h);
    const d = out.data;
    const s = S.src.data;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const gi = (y0 + y) * BS + (x0 + x);
        if (!mask[gi]) continue;
        let r = s[gi * 4], gg = s[gi * 4 + 1], b = s[gi * 4 + 2];
        // 边缘泛白，像撕开后露出来的纸芯
        const e1 = !inM(x0 + x - 1, y0 + y) || !inM(x0 + x + 1, y0 + y) ||
                   !inM(x0 + x, y0 + y - 1) || !inM(x0 + x, y0 + y + 1);
        const e2 = !inM(x0 + x - 2, y0 + y) || !inM(x0 + x + 2, y0 + y) ||
                   !inM(x0 + x, y0 + y - 2) || !inM(x0 + x, y0 + y + 2);
        const k = e1 ? 0.62 : e2 ? 0.2 : 0;
        if (k) {
          r += (250 - r) * k;
          gg += (248 - gg) * k;
          b += (242 - b) * k;
        }
        const o = (y * w + x) * 4;
        d[o] = r;
        d[o + 1] = gg;
        d[o + 2] = b;
        d[o + 3] = 255;
      }
    }
    cg.putImageData(out, 0, 0);

    return {
      mask,
      bbox: { x0, y0, x1, y1 },
      w, h, cv: c, area,
      cx: sx / area,
      cy: sy / area,
      hx: BX + x0,          // 归位后的逻辑坐标
      hy: BY + y0,
      px: BX + x0,          // 当前位置
      py: BY + y0,
      locked: false,
    };
  }

  /** 划线 → 带锯齿、两头延长的折线。同一个 seed 出来的结果一样，预览和实际撕口才对得上 */
  function tearPath(points, seed) {
    const rnd = mulberry32(seed);
    const first = points[0];
    const last = points[points.length - 1];
    const ext = (a, b) => {
      const dx = a.x - b.x, dy = a.y - b.y;
      const l = Math.hypot(dx, dy) || 1;
      return { x: a.x + (dx / l) * EXTEND, y: a.y + (dy / l) * EXTEND };
    };
    const raw = [ext(first, points[1]), ...points, ext(last, points[points.length - 2])];

    const out = [];
    const STEP = 9;
    for (let i = 0; i < raw.length - 1; i++) {
      const a = raw[i], b = raw[i + 1];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 0.5) continue;
      const n = Math.max(1, Math.round(len / STEP));
      const nx = -dy / len, ny = dx / len;
      for (let k = 0; k < n; k++) {
        const t = k / n;
        const j = (rnd() * 2 - 1) * 2.6;   // 垂直方向抖一点，撕口才毛
        out.push({ x: a.x + dx * t + nx * j, y: a.y + dy * t + ny * j });
      }
    }
    out.push(last);
    return out;
  }

  /** 把撕口栅格化成一张全尺寸掩码 */
  function buildCut(points, seed) {
    const path = tearPath(points, seed);
    const c = document.createElement('canvas');
    c.width = BS;
    c.height = BS;
    const cg = c.getContext('2d');
    cg.strokeStyle = '#fff';
    cg.lineWidth = CUT_W;
    cg.lineCap = 'round';
    cg.lineJoin = 'round';
    cg.beginPath();
    cg.moveTo(path[0].x, path[0].y);
    for (let i = 1; i < path.length; i++) cg.lineTo(path[i].x, path[i].y);
    cg.stroke();
    const d = cg.getImageData(0, 0, BS, BS).data;
    const m = new Uint8Array(BS * BS);
    for (let i = 0; i < m.length; i++) if (d[i * 4 + 3] > 0) m[i] = 1;
    return { mask: m, path };
  }

  /** 用割缝去切一片。切不开（<2 块）返回 null。 */
  function splitPiece(p, cut) {
    const { x0, y0, x1, y1 } = p.bbox;
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;

    // 局部视图：这片里、且没被割缝占掉的像素
    const loc = new Uint8Array(w * h);
    let touched = false;
    for (let y = 0; y < h; y++) {
      const row = (y0 + y) * BS + x0;
      for (let x = 0; x < w; x++) {
        if (!p.mask[row + x]) continue;
        if (cut[row + x]) touched = true;
        else loc[y * w + x] = 1;
      }
    }
    if (!touched) return null;

    // 连通域（4 邻接，入栈即标记，栈不会超 w*h）
    const lab = new Int32Array(w * h);
    const stack = new Int32Array(w * h);
    const comps = [];
    for (let i = 0; i < w * h; i++) {
      if (!loc[i] || lab[i]) continue;
      const id = comps.length + 1;
      const samples = [];
      let area = 0;
      let sp = 0;
      lab[i] = id;
      stack[sp++] = i;
      while (sp) {
        const cur = stack[--sp];
        area++;
        if (samples.length < 48) samples.push(cur);
        const cx = cur % w;
        const cy = (cur / w) | 0;
        let nb;
        if (cx > 0) { nb = cur - 1; if (loc[nb] && !lab[nb]) { lab[nb] = id; stack[sp++] = nb; } }
        if (cx < w - 1) { nb = cur + 1; if (loc[nb] && !lab[nb]) { lab[nb] = id; stack[sp++] = nb; } }
        if (cy > 0) { nb = cur - w; if (loc[nb] && !lab[nb]) { lab[nb] = id; stack[sp++] = nb; } }
        if (cy < h - 1) { nb = cur + w; if (loc[nb] && !lab[nb]) { lab[nb] = id; stack[sp++] = nb; } }
      }
      comps.push({ id, area, samples });
    }

    const big = comps.filter((c) => c.area >= MIN_AREA);
    if (big.length < 2) return null;

    // 太小的不算一片，并给贴着它的那一片
    const owner = new Int32Array(comps.length + 1).fill(-1);
    big.forEach((c, k) => { owner[c.id] = k; });
    for (const c of comps) {
      if (owner[c.id] >= 0) continue;
      const vote = new Map();
      const voteFor = (n) => {
        if (n < 0 || n >= w * h || !lab[n]) return;
        const k = owner[lab[n]];
        if (k >= 0) vote.set(k, (vote.get(k) || 0) + 1);
      };
      for (const li of c.samples) {
        const cx = li % w;
        const cy = (li / w) | 0;
        if (cx > 0) voteFor(li - 1);
        if (cx < w - 1) voteFor(li + 1);
        if (cy > 0) voteFor(li - w);
        if (cy < h - 1) voteFor(li + w);
      }
      let best = -1, bestN = 0;
      for (const [k, n] of vote) if (n > bestN) { best = k; bestN = n; }
      owner[c.id] = best >= 0 ? best : 0;
    }

    const masks = big.map(() => new Uint8Array(BS * BS));
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const id = lab[y * w + x];
        if (!id) continue;
        const k = owner[id];
        if (k < 0) continue;
        masks[k][(y0 + y) * BS + x0 + x] = 1;
      }
    }
    return masks.map(makePiece);
  }

  // ---------------------------------------------------------------- 图片

  function loadFromCanvas(c) {
    S.imgCv = c;
    S.src = c.getContext('2d').getImageData(0, 0, BS, BS);
    resetPieces();
  }

  function drawSquare(img) {
    const c = document.createElement('canvas');
    c.width = BS;
    c.height = BS;
    const cg = c.getContext('2d');
    const s = Math.min(img.naturalWidth, img.naturalHeight);
    const sx = (img.naturalWidth - s) / 2;
    const sy = (img.naturalHeight - s) / 2;
    cg.drawImage(img, sx, sy, s, s, 0, 0, BS, BS);
    loadFromCanvas(c);
  }

  function loadFile(file) {
    if (!file || !file.type.startsWith('image/')) return toast('要一张图片');
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      drawSquare(img);
      toast('换好了，接着撕');
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      toast('这张图读不了');
    };
    img.src = url;
  }

  /** 没图也能玩：现画一张。纹理要碎，不然拼的时候分不清。 */
  function drawPreset(i) {
    const c = document.createElement('canvas');
    c.width = BS;
    c.height = BS;
    const cg = c.getContext('2d');
    const rnd = mulberry32(20261204 + i * 977);
    const hsl = (h, s, l) => `hsl(${h} ${s}% ${l}%)`;

    if (i % 2 === 0) {
      // 花砖：每块颜色、图案都不同
      const N = 8;
      const t = BS / N;
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const h = Math.floor(rnd() * 360);
          cg.fillStyle = hsl(h, 46, 30 + rnd() * 26);
          cg.fillRect(x * t, y * t, t, t);
          cg.fillStyle = hsl((h + 140 + rnd() * 80) % 360, 60, 62);
          const cx = x * t + t / 2;
          const cy = y * t + t / 2;
          const kind = Math.floor(rnd() * 4);
          if (kind === 0) {
            cg.beginPath();
            cg.arc(cx, cy, t * 0.3, 0, Math.PI * 2);
            cg.fill();
          } else if (kind === 1) {
            cg.beginPath();
            cg.moveTo(cx, cy - t * 0.32);
            cg.lineTo(cx + t * 0.32, cy + t * 0.28);
            cg.lineTo(cx - t * 0.32, cy + t * 0.28);
            cg.closePath();
            cg.fill();
          } else if (kind === 2) {
            cg.lineWidth = t * 0.1;
            cg.strokeStyle = cg.fillStyle;
            cg.beginPath();
            cg.arc(cx, cy, t * 0.26, 0, Math.PI * 2);
            cg.stroke();
          } else {
            cg.fillRect(cx - t * 0.28, cy - t * 0.09, t * 0.56, t * 0.18);
          }
        }
      }
    } else {
      // 风景：渐变天 + 太阳 + 三层山 + 水纹
      const sky = cg.createLinearGradient(0, 0, 0, BS);
      sky.addColorStop(0, '#1d2b53');
      sky.addColorStop(0.45, '#c96f4a');
      sky.addColorStop(0.7, '#f0c27a');
      sky.addColorStop(1, '#2a4a5c');
      cg.fillStyle = sky;
      cg.fillRect(0, 0, BS, BS);
      cg.fillStyle = '#ffe9b0';
      cg.beginPath();
      cg.arc(BS * 0.68, BS * 0.36, 58, 0, Math.PI * 2);
      cg.fill();
      for (let k = 0; k < 3; k++) {
        cg.fillStyle = ['#3b3a52', '#2c2f45', '#1d2233'][k];
        cg.beginPath();
        cg.moveTo(0, BS);
        let y = BS * (0.5 + k * 0.09);
        cg.lineTo(0, y);
        for (let x = 0; x <= BS; x += 32) {
          y += (rnd() - 0.5) * 44;
          cg.lineTo(x, y);
        }
        cg.lineTo(BS, BS);
        cg.closePath();
        cg.fill();
      }
      for (let k = 0; k < 90; k++) {
        cg.fillStyle = hsl(190 + rnd() * 40, 40, 70 + rnd() * 20);
        cg.globalAlpha = 0.5;
        cg.fillRect(rnd() * BS, BS * 0.78 + rnd() * BS * 0.2, 20 + rnd() * 60, 3);
      }
      cg.globalAlpha = 1;
    }
    loadFromCanvas(c);
  }

  function resetPieces() {
    tweens.clear();
    S.pieces = [makePiece(new Uint8Array(BS * BS).fill(1))];
    S.phase = 'tear';
    S.stroke = [];
    S.drag = null;
    S.ghost = false;
    S.locked = 0;
    $('#done').hidden = true;
    sync();
    dirty();
  }

  // ---------------------------------------------------------------- 撕

  function applyStroke(points) {
    if (S.phase !== 'tear' || points.length < 2) return false;
    if (S.pieces.length >= MAX_PIECES) {
      toast(`最多撕到 ${MAX_PIECES} 片`);
      return false;
    }
    const { mask: cut } = buildCut(points, S.strokeSeed);
    const next = [];
    let changed = false;
    for (const p of S.pieces) {
      const parts = splitPiece(p, cut);
      if (!parts) { next.push(p); continue; }
      changed = true;
      next.push(...parts);
    }
    if (!changed) {
      toast('这一道没撕开，要整道划过去');
      return false;
    }
    S.pieces = next;
    sndTear();
    sync();
    dirty();
    return true;
  }

  /** 替我撕：每次挑最大的一片，从它的质心斜着划一道 */
  function autoTear(target) {
    let guard = 0;
    while (S.pieces.length < target && guard++ < 300) {
      let big = S.pieces[0];
      for (const p of S.pieces) if (p.area > big.area) big = p;
      const ang = Math.random() * Math.PI;
      const half = Math.hypot(big.w, big.h) / 2 + 24;
      const a = { x: big.cx - Math.cos(ang) * half, y: big.cy - Math.sin(ang) * half };
      const b = { x: big.cx + Math.cos(ang) * half, y: big.cy + Math.sin(ang) * half };
      const { mask: cut } = buildCut([a, b], rand32());
      const parts = splitPiece(big, cut);
      if (!parts) continue;
      S.pieces.splice(S.pieces.indexOf(big), 1, ...parts);
    }
    sndTear();
    sync();
    dirty();
  }

  // ---------------------------------------------------------------- 拼

  function scatter() {
    if (S.pieces.length < 2) return;
    tweens.clear();
    S.phase = 'play';
    S.locked = 0;
    S.ghost = false;
    $('#done').hidden = true;
    // 大的先放，小的压在上面，谁都不容易被挡住
    S.pieces.sort((a, b) => b.area - a.area);
    const placed = [];
    for (const p of S.pieces) {
      p.locked = false;
      // 每次随机挑 16 个落点，取和已放碎片重叠最少的那个
      let best = null;
      let bestCost = Infinity;
      for (let k = 0; k < 16; k++) {
        const tx = TRAY.x + Math.random() * Math.max(0, TRAY.w - p.w);
        const ty = TRAY.y + Math.random() * Math.max(0, TRAY.h - p.h);
        let cost = 0;
        for (const q of placed) {
          const ox = Math.min(tx + p.w, q.tx + q.w) - Math.max(tx, q.tx);
          const oy = Math.min(ty + p.h, q.ty + q.h) - Math.max(ty, q.ty);
          if (ox > 0 && oy > 0) cost += ox * oy;
        }
        if (cost < bestCost) {
          bestCost = cost;
          best = { tx, ty };
        }
      }
      placed.push({ tx: best.tx, ty: best.ty, w: p.w, h: p.h });
      tweenTo(p, best.tx, best.ty, 420 + Math.random() * 200);
    }
    sync();
    dirty();
  }

  function tweenTo(p, tx, ty, ms) {
    tweens.set(p, { x0: p.px, y0: p.py, tx, ty, t0: performance.now(), ms });
  }

  function hit(p) {
    for (let i = S.pieces.length - 1; i >= 0; i--) {
      const q = S.pieces[i];
      if (q.locked) continue;
      const ix = Math.round(p.x - q.px) + q.bbox.x0;
      const iy = Math.round(p.y - q.py) + q.bbox.y0;
      if (ix < q.bbox.x0 || ix > q.bbox.x1 || iy < q.bbox.y0 || iy > q.bbox.y1) continue;
      if (q.mask[iy * BS + ix]) return q;
    }
    return null;
  }

  /**
   * 触摸拖拽时该把碎片抬多高（逻辑像素）。
   * 理想是手指落在碎片下沿再往下一指宽，这样整片都看得见、落点也看得见。
   * 但手指不能被抬出屏幕：碎片要能放到板子最下面一排，所以按「手指还够得着多低」封顶。
   */
  function liftFor(d) {
    const q = d.piece;
    const below = q.h - d.dy;                      // 抓点以下还有多高
    const want = Math.max(LIFT_MIN_PX, Math.min(LIFT_MAX_PX, below * scale + LIFT_GAP_PX)) / scale;
    // 手指能到的最低处：画布底边往下，直到可视区域底边
    const r = cv.getBoundingClientRect();
    const vh = Math.min(window.innerHeight || Infinity, document.documentElement.clientHeight || Infinity);
    const reach = Math.max(0, vh - r.bottom) / scale;
    const room = H + reach - (BY + BS) + below;    // 放到最下一排时手指还能在多低
    return Math.max(0, Math.min(want, room));
  }

  /** 按当前手指位置 + 抬起量摆放被拖着的碎片 */
  function placeDrag() {
    const d = S.drag;
    if (!d) return;
    const q = d.piece;
    q.px = Math.max(-q.w + 40, Math.min(W - 40, d.fx - d.dx));
    q.py = Math.max(-q.h + 40, Math.min(H - 40, d.fy - d.dy - d.lift));
  }

  function dropPiece(p) {
    tweens.delete(p);   // 归位了就别再被动画拉走
    const d = Math.hypot(p.px - p.hx, p.py - p.hy);
    if (d > snap) return;
    p.px = p.hx;
    p.py = p.hy;
    p.locked = true;
    S.locked++;
    sndSnap();
    if (S.locked === S.pieces.length) {
      S.phase = 'done';
      $('#done-line').textContent = `${S.pieces.length} 片，一张不差。`;
      setTimeout(() => {
        $('#done').hidden = false;
      }, 350);
    }
    sync();
    dirty();
  }

  // ---------------------------------------------------------------- 画

  /**
   * 按可用宽高挑版式：哪个放大倍数大选哪个。
   * 盒子尺寸自己算：留白会把画布内容和指针坐标错开。
   */
  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const stage = cv.parentElement;

    const measure = () => {
      const cs = getComputedStyle(stage);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      return { w: stage.clientWidth - padX, h: stage.clientHeight };
    };
    const kOf = (L, m) => Math.min(m.w / L.W, m.h / L.H);
    const pickFor = (m) => {
      const kL = kOf(LAYOUTS.land, m);
      const kP = kOf(LAYOUTS.port, m);
      // 竖屏只在明显更大时切换，免得临界尺寸来回跳
      return { pick: kP > kL * 1.02 ? 'port' : 'land', kL, kP };
    };

    // 竖屏版式会带上更紧凑的顶栏/工具栏，stage 会因此变高。
    // 所以先把 data-layout 落下去，再量一次，不然画布按旧高度算会白扔一截。
    let m = measure();
    let { pick } = pickFor(m);
    if (document.body.dataset.layout !== pick) {
      document.body.dataset.layout = pick;
      m = measure();
      ({ pick } = pickFor(m));
    }

    const { kL, kP } = pickFor(m);
    if (m.w <= 0 || m.h <= 0) return;   // 舞台还没布局出来（0 宽高）就先别算
    const L = LAYOUTS[pick];
    const k = Math.min(pick === 'port' ? kP : kL, 1);
    const changed = pick !== LAYOUT;

    LAYOUT = pick;
    W = L.W; H = L.H; BX = L.BX; BY = L.BY; TRAY = L.TRAY;
    scale = k;
    snap = Math.max(26, SNAP_MIN_PX / k);

    // 尺寸没变就别重设：改 canvas 的 width/height 会把画面清空
    const cw = Math.round(W * dpr);
    const ch = Math.round(H * dpr);
    if (cv.width !== cw) cv.width = cw;
    if (cv.height !== ch) cv.height = ch;
    cv.style.width = Math.round(W * k) + 'px';
    cv.style.height = Math.round(H * k) + 'px';

    if (changed) relayout();
    dirty();
  }

  /** 版式换了（转屏 / 改窗口大小）：归位坐标跟着板子走，散着的碎片收回新托盘 */
  function relayout() {
    tweens.clear();
    S.drag = null;
    S.stroke = [];
    cv.classList.remove('dragging');
    for (const p of S.pieces) {
      p.hx = BX + p.bbox.x0;
      p.hy = BY + p.bbox.y0;
      if (p.locked || S.phase === 'tear') {
        p.px = p.hx;
        p.py = p.hy;
      } else {
        p.px = Math.max(TRAY.x, Math.min(TRAY.x + Math.max(0, TRAY.w - p.w), p.px));
        p.py = Math.max(TRAY.y, Math.min(TRAY.y + Math.max(0, TRAY.h - p.h), p.py));
      }
    }
  }

  function draw() {
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    // 拼图板
    g.fillStyle = '#191715';
    g.strokeStyle = '#2c2924';
    g.lineWidth = 1;
    g.beginPath();
    g.roundRect(BX - 14, BY - 14, BS + 28, BS + 28, 10);
    g.fill();
    g.stroke();

    // 托盘：撕的阶段是空的，竖屏下会白占半屏，所以只在拼的时候画
    if (S.phase !== 'tear') {
      g.strokeStyle = '#221f1c';
      g.setLineDash([6, 8]);
      g.beginPath();
      g.roundRect(TRAY.x - 14, TRAY.y - 14, TRAY.w + 28, TRAY.h + 28, 10);
      g.stroke();
      g.setLineDash([]);
    }

    if (S.ghost) {
      g.globalAlpha = 0.2;
      g.drawImage(S.imgCv, BX, BY, BS, BS);
      g.globalAlpha = 1;
    }

    // 已归位的先画，没有投影
    for (const p of S.pieces) if (p.locked) g.drawImage(p.cv, p.px, p.py);

    // 散着的：撕的阶段贴着不投影（只露出白色撕口），拼的阶段带投影
    for (const p of S.pieces) {
      if (p.locked || p === S.drag?.piece) continue;
      if (S.phase !== 'tear') {
        g.shadowColor = 'rgba(0,0,0,0.45)';
        g.shadowBlur = 10;
        g.shadowOffsetY = 4;
      }
      g.drawImage(p.cv, p.px, p.py);
      g.shadowColor = 'transparent';
      g.shadowBlur = 0;
      g.shadowOffsetY = 0;
    }

    if (S.drag) {
      const p = S.drag.piece;
      // 抬得越高影子越远，才像真的离开了桌面
      const up = S.drag.lift * scale;
      g.shadowColor = 'rgba(0,0,0,0.6)';
      g.shadowBlur = 22 + up * 0.25;
      g.shadowOffsetY = 10 + up * 0.45;
      g.drawImage(p.cv, p.px, p.py);
      g.shadowColor = 'transparent';
      g.shadowBlur = 0;
      g.shadowOffsetY = 0;
    }

    // 正在划的这一道：先画出撕口，松开才真的撕开
    if (S.stroke.length >= 2) {
      const path = tearPath(S.stroke, S.strokeSeed);
      g.strokeStyle = 'rgba(255,250,240,0.9)';
      g.lineWidth = CUT_W;
      g.lineCap = 'round';
      g.lineJoin = 'round';
      g.beginPath();
      g.moveTo(BX + path[0].x, BY + path[0].y);
      for (let i = 1; i < path.length; i++) g.lineTo(BX + path[i].x, BY + path[i].y);
      g.stroke();
    }
  }

  function frame() {
    const now = performance.now();
    if (tweens.size) {
      for (const [p, t] of tweens) {
        const k = Math.min(1, (now - t.t0) / t.ms);
        const e = 1 - Math.pow(1 - k, 3);
        p.px = t.x0 + (t.tx - t.x0) * e;
        p.py = t.y0 + (t.ty - t.y0) * e;
        if (k >= 1) tweens.delete(p);
      }
      S.dirty = true;
    }
    // 抬起的动画：手指不动碎片也要挪上去
    const d = S.drag;
    if (d && d.lift !== d.liftTo) {
      const k = Math.min(1, Math.max(0, (now - d.liftT0) / LIFT_MS));
      d.lift = d.liftTo * (1 - Math.pow(1 - k, 3));
      if (k >= 1) d.lift = d.liftTo;
      placeDrag();
      S.dirty = true;
    }
    if (S.dirty) {
      S.dirty = false;
      draw();
    }
    requestAnimationFrame(frame);
  }

  function sync() {
    document.body.dataset.phase = S.phase;
    $('#count').textContent =
      S.phase === 'tear'
        ? `已撕成 ${S.pieces.length} 片`
        : `已拼 ${S.locked} / ${S.pieces.length}`;
    $('#btn-start').disabled = S.pieces.length < 2;
    $('#btn-auto').textContent = `替我撕到 ${TARGET} 片`;
    // 提示语和工具栏都会改变可用高度（窄屏上会折行），所以先落文案、再量尺寸。
    // 跑两遍：版式一变提示语也跟着变，两边互相收敛。
    for (let i = 0; i < 2; i++) {
      document.body.dataset.layout = LAYOUT;
      const h = HINTS[S.phase];
      $('#hint').textContent = (typeof h === 'string' ? h : h[LAYOUT]) || '';
      resize();
    }
  }

  // ---------------------------------------------------------------- 输入

  function capture(e) {
    try { cv.setPointerCapture(e.pointerId); } catch (_) {}
  }

  cv.addEventListener('pointerdown', (e) => {
    const p = toLogical(e);
    audio();
    if (S.phase === 'tear') {
      // 图外也能起笔：真撕纸就是从纸边外面开始的，两头延长线会兜住
      S.stroke = [toImg(p)];
      S.strokeSeed = rand32();
      capture(e);
      dirty();
    } else if (S.phase === 'play') {
      const piece = hit(p);
      if (!piece) return;
      tweens.delete(piece);
      // 手指会把落点挡住：触摸拖拽时把碎片抬到手指上方，鼠标不抬（鼠标看得见指针）
      const touch = e.pointerType === 'touch' || e.pointerType === 'pen';
      S.drag = {
        piece, dx: p.x - piece.px, dy: p.y - piece.py,
        fx: p.x, fy: p.y,            // 手指当前位置
        sx: p.x, sy: p.y,            // 按下的位置，用来判断是不是真的开始拖了
        touch, started: false,
        lift: 0, liftTo: 0, liftT0: 0,
      };
      S.pieces.splice(S.pieces.indexOf(piece), 1);
      S.pieces.push(piece);
      cv.classList.add('dragging');
      capture(e);
      dirty();
    }
  });

  cv.addEventListener('pointermove', (e) => {
    const p = toLogical(e);
    if (S.drag) {
      const d = S.drag;
      d.fx = p.x;
      d.fy = p.y;
      // 先挪够一点再抬：轻点一下碎片不该跳走
      if (!d.started && Math.hypot(p.x - d.sx, p.y - d.sy) * scale >= DRAG_START_PX) {
        d.started = true;
        if (d.touch) {
          d.liftTo = liftFor(d);
          d.liftT0 = performance.now();
        }
      }
      placeDrag();
      dirty();
    } else if (S.stroke.length) {
      const last = S.stroke[S.stroke.length - 1];
      const q = toImg(p);
      if (Math.hypot(q.x - last.x, q.y - last.y) >= 3) {
        S.stroke.push(q);
        dirty();
      }
    }
  });

  function endStroke() {
    if (!S.stroke.length) return;
    const pts = S.stroke;
    S.stroke = [];
    applyStroke(pts);
    dirty();
  }

  function endDrag() {
    const d = S.drag;
    if (!d) return;
    cv.classList.remove('dragging');
    // 抬起动画还没走完就松手：直接落到最终位置再判吸附，
    // 这样「松手时手指在哪」和「碎片最后在哪」不会差一截
    if (d.lift !== d.liftTo) {
      d.lift = d.liftTo;
      placeDrag();
    }
    S.drag = null;
    dropPiece(d.piece);
    dirty();
  }

  cv.addEventListener('pointerup', () => { endStroke(); endDrag(); });
  cv.addEventListener('pointercancel', () => { S.stroke = []; endDrag(); dirty(); });

  // 按钮
  $('#btn-auto').addEventListener('click', () => {
    audio();
    autoTear(TARGET);
    toast(S.pieces.length >= TARGET ? `撕成 ${S.pieces.length} 片了` : '撕不动了，就这样吧');
  });

  $('#btn-start').addEventListener('click', () => {
    audio();
    scatter();
  });

  $('#btn-shuffle').addEventListener('click', scatter);

  const peekOn = (e) => { e.preventDefault(); S.ghost = true; dirty(); };
  const peekOff = () => { S.ghost = false; dirty(); };
  $('#btn-peek').addEventListener('pointerdown', peekOn);
  $('#btn-peek').addEventListener('pointerup', peekOff);
  $('#btn-peek').addEventListener('pointerleave', peekOff);
  $('#btn-peek').addEventListener('pointercancel', peekOff);

  $('#btn-file').addEventListener('click', () => $('#file').click());
  $('#file').addEventListener('change', (e) => {
    loadFile(e.target.files[0]);
    e.target.value = '';
  });

  $('#btn-mute').addEventListener('click', (e) => {
    muted = !muted;
    e.currentTarget.setAttribute('aria-pressed', String(muted));
    e.currentTarget.textContent = muted ? '声音：关' : '声音：开';
  });

  $('#btn-again').addEventListener('click', () => {
    $('#done').hidden = true;
    drawPreset(Math.floor(Math.random() * 2));
    toast('新的一张，接着撕');
  });

  // 拖一张图进来也能换
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (f) loadFile(f);
  });

  window.addEventListener('resize', resize);

  // ---------------------------------------------------------------- 启动

  resize();
  drawPreset(0);
  requestAnimationFrame(frame);

  // 给自测和好奇的人留的入口
  window.__tear = {
    S, tweens, applyStroke, autoTear, scatter, hit, dropPiece,
    toLogical, makePiece, sync, draw, resize, relayout, frame, loadFile,
    liftFor, placeDrag,
    BS,
    // 布局是动态的，自测得读当前值
    layout: () => ({ name: LAYOUT, W, H, BX, BY, TRAY, scale, snap }),
  };
})();
