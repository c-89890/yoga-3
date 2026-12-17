/* =====================================================================
 * src/stdPose.js —— 由数据库评分标准（pose_angle_standard）合成“标准人形轮廓”
 *
 * 思路：
 *   1. 骨长（躯干 / 大臂 / 小臂 / 大腿 / 小腿 / 脚 / 头半径）取用户自己的 landmark，
 *      这样人形轮廓的体型比例与用户一致；
 *   2. 各关节角度取数据库标准区间 [min_angle, max_angle] 的中点作为目标角度，
 *      从髋中心做二维正向运动学，重新摆出“标准姿势”的 33 点骨架；
 *   3. 用户当前朝向（左倾/右倾、四肢摆向）只用来决定旋转方向，保证标准骨架
 *      和用户实际做的动作在同一侧，不会镜像跑偏。
 *
 * 数据库 joint_name 关键词映射（与 dbScore.js 的 drawAngleAnalysis 一致）：
 *   膝  → 膝关节角 ∠(髋, 膝, 踝)
 *   髋  → 髋关节角 ∠(肩, 髋, 膝)
 *   肩  → 肩关节角 ∠(肘, 肩, 髋)
 *   肘  → 肘关节角 ∠(肩, 肘, 腕)
 *   脊柱/躯干/背 → 躯干相对竖直方向的倾角
 *   双臂/臂 → 仅做判别，合成骨架时跳过（语义不唯一，避免画歪）
 * ===================================================================== */

const HULL_PTS = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32];

const V = {
  sub: (a, b) => [a[0] - b[0], a[1] - b[1]],
  add: (a, b) => [a[0] + b[0], a[1] + b[1]],
  mul: (a, k) => [a[0] * k, a[1] * k],
  len: (a) => Math.hypot(a[0], a[1]) || 1e-6,
  norm: (a) => { const l = Math.hypot(a[0], a[1]) || 1e-6; return [a[0] / l, a[1] / l]; },
  dot: (a, b) => a[0] * b[0] + a[1] * b[1],
  perp: (a) => [-a[1], a[0]],
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v));

function P(lm, i) {
  const p = lm?.[i];
  return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? [p.x, p.y] : null;
}

/** 三点夹角（度），b 为顶点 */
export function angle3(a, b, c) {
  const v1 = V.sub(a, b), v2 = V.sub(c, b);
  const m = V.len(v1) * V.len(v2);
  return Math.acos(clamp(V.dot(v1, v2) / m, -1, 1)) * 180 / Math.PI;
}

/** 向量旋转（屏幕坐标 y 向下；deg>0 视觉上为顺时针） */
function rot(d, deg) {
  const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
  return [d[0] * c - d[1] * s, d[0] * s + d[1] * c];
}

/** 把 base 旋转 ±deg，取与 prefers 方向更接近的那一个 */
function rotToward(base, deg, prefer) {
  const a = rot(base, deg), b = rot(base, -deg);
  if (!prefer) return a;
  const pd = V.norm(prefer);
  return V.dot(a, pd) >= V.dot(b, pd) ? a : b;
}

function sideOf(name) {
  if (/左|left/i.test(name)) return 'L';
  if (/右|right/i.test(name)) return 'R';
  return 'B';
}

/* ---------------- 从 DB 标准行解析目标角度（口径与 main.py measure_joint 一致） ----------------
 *  measure_joint 的约定：
 *    膝关节        ∠(髋, 膝, 踝)                      → 内角，直接用
 *    髋关节        ∠(同侧肩, 髋, 膝)                  → 内角，直接用
 *    肩关节        ∠(肘, 肩, 髋)                      → 内角，直接用
 *    xxx屈曲       返回 180 − 内角                     → 内角 = 180 − 值
 *    髋关节上顶角度 ∠(肩中点, 髋中点, 膝中点)          → 内角，直接用
 *    脊柱…角度     ∠(颈, 髋中点, 竖直向下)，180°=直立  → 躯干相对竖直倾角 = 180 − 值
 *    双臂…夹角     ∠(左腕, 颈, 右腕)                   → 不合适单独驱动手臂，跳过
 *   前腿/后腿/支撑腿/抬起腿 → 与后端一样，按用户当前膝盖弯曲程度推断左右
 * -------------------------------------------------------------------------------- */
export function targetsFromStandards(standards, cur) {
  const T = {
    knee:     { L: cur.kL, R: cur.kR },
    hip:      { L: cur.hL, R: cur.hR },
    shoulder: { L: cur.sL, R: cur.sR },
    elbow:    { L: cur.eL, R: cur.eR },
    torso:    cur.torso,
  };
  const put = (g, side, v) => {
    if (side === 'L' || side === 'B') T[g].L = v;
    if (side === 'R' || side === 'B') T[g].R = v;
  };

  // 与 main.py 的 _infer_front / _support_side 相同：弯得更深的是前腿，更直的是支撑腿
  const front = cur.kL <= cur.kR ? 'L' : 'R';
  const back = front === 'L' ? 'R' : 'L';
  const support = cur.kL >= cur.kR ? 'L' : 'R';
  const lifted = support === 'L' ? 'R' : 'L';

  for (const r of standards || []) {
    const name = String(r.joint ?? r.joint_name ?? r.name ?? '').replace(/\s+/g, '');
    if (!name) continue;
    const lo = num(r.min ?? r.min_angle), hi = num(r.max ?? r.max_angle);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    const mid = (lo + hi) / 2;

    // 脊柱：后端 180° = 完全直立
    if (/脊柱|躯干/.test(name)) {
      T.torso = clamp(180 - mid, 0, 110);
      continue;
    }
    // 双臂夹角：∠(左腕, 颈, 右腕)，无法唯一驱动单侧手臂
    if (/双臂|臂/.test(name)) continue;

    // 髋上顶：∠(肩中点, 髋中点, 膝中点) ≈ 髋关节角
    if (/上顶/.test(name)) {
      put('hip', 'B', clamp(mid, 5, 179));
      continue;
    }

    // 屈曲类：后端返回 180 − 内角，取区间中点后换算回内角
    const interior = /屈曲/.test(name) ? 180 - mid : mid;

    let side = sideOf(name);
    if (side === 'B') {
      if (/前腿/.test(name)) side = front;
      else if (/后腿/.test(name)) side = back;
      else if (/支撑腿/.test(name)) side = support;
      else if (/抬起腿/.test(name)) side = lifted;
    }

    if (/膝/.test(name)) put('knee', side, clamp(interior, 5, 179));
    else if (/肘/.test(name)) put('elbow', side, clamp(interior, 5, 179));
    else if (/髋/.test(name)) put('hip', side, clamp(interior, 5, 179));
    else if (/肩/.test(name)) put('shoulder', side, clamp(interior, 5, 179));
  }
  return T;
}

/* ---------------- 由用户体型 + 目标角度合成标准骨架 ---------------- */
export function buildStandardSkeleton(lm, standards) {
  if (!lm || lm.length < 33) return null;

  const p = new Array(33).fill(null);
  for (let i = 0; i < 33; i++) p[i] = P(lm, i);

  const need = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];
  for (const i of need) if (!p[i]) return null;

  /* 用户当前角度（缺省目标 + 方向偏好） */
  const cur = {
    kL: angle3(p[23], p[25], p[27]), kR: angle3(p[24], p[26], p[28]),
    hL: angle3(p[11], p[23], p[25]), hR: angle3(p[12], p[24], p[26]),
    sL: angle3(p[13], p[11], p[23]), sR: angle3(p[14], p[12], p[24]),
    eL: angle3(p[11], p[13], p[15]), eR: angle3(p[12], p[14], p[16]),
    torso: 0,
  };
  const hipC0 = [(p[23][0] + p[24][0]) / 2, (p[23][1] + p[24][1]) / 2];
  const shC0  = [(p[11][0] + p[12][0]) / 2, (p[11][1] + p[12][1]) / 2];
  const torsoVec0 = V.sub(shC0, hipC0);
  cur.torso = Math.abs(Math.atan2(torsoVec0[0], Math.max(1e-6, Math.abs(torsoVec0[1]))) * 180 / Math.PI);

  const T = targetsFromStandards(standards, cur);

  /* 输出骨架：先复制用户点（visibility 等保留），再覆盖人体主要关节 */
  const out = lm.map((q, i) => (q ? { ...q, x: q.x, y: q.y } : { x: p[i]?.[0] ?? 0, y: p[i]?.[1] ?? 0, visibility: 0 }));
  const set = (i, xy) => { out[i] = { ...(out[i] || {}), x: xy[0], y: xy[1], visibility: 0.9 }; };

  /* ---- 躯干：髋中心为锚点，按目标躯干倾角重建上半身 ---- */
  const torsoLen = V.len(torsoVec0);
  const leanSign = Math.sign(shC0[0] - hipC0[0]) || 1;
  const tiltRad = T.torso * Math.PI / 180;
  // u：髋中心 → 肩中心（向上）
  const u = [Math.sin(tiltRad) * leanSign, -Math.cos(tiltRad)];

  // r：垂直于躯干、从“左”指向“右”（与用户当前肩线方向一致）
  const shVec0 = V.sub(p[12], p[11]);
  const hpVec0 = V.sub(p[24], p[23]);
  let r = V.perp(u); // 当 u=[0,-1] 时 r=[1,0]，指向屏幕右
  if (V.dot(r, shVec0) < 0) r = V.mul(r, -1);

  const hwSh = V.len(shVec0) / 2;
  const hwHp = V.len(hpVec0) / 2;
  const shC = V.add(hipC0, V.mul(u, torsoLen));
  const shL = V.sub(shC, V.mul(r, hwSh));
  const shR = V.add(shC, V.mul(r, hwSh));
  const hpL = V.sub(hipC0, V.mul(r, hwHp));
  const hpR = V.add(hipC0, V.mul(r, hwHp));

  set(11, shL); set(12, shR); set(23, hpL); set(24, hpR);
  // 躯干中线点（MediaPipe 没有 19/20 等，这里不写）

  /* ---- 腿：髋角 → 膝角 → 脚 ---- */
  const buildLeg = (side, H, S, hip, knee, ankle, foot) => {
    const thighLen = V.len(V.sub(knee, hip));
    const shinLen = V.len(V.sub(ankle, knee));
    const footLen = foot ? V.len(V.sub(foot, ankle)) : shinLen * 0.28;

    // 髋角定义与数据库一致：∠(同侧肩, 髋, 膝)
    const base = V.norm(V.sub(S, H));                    // 髋 → 同侧肩
    const dirThigh = rotToward(base, T.hip[side], V.sub(knee, hip));
    const nKnee = V.add(H, V.mul(dirThigh, thighLen));

    const baseK = V.norm(V.sub(H, nKnee));               // 膝 → 髋
    const dirShin = rotToward(baseK, T.knee[side], V.sub(ankle, knee));
    const nAnkle = V.add(nKnee, V.mul(dirShin, shinLen));

    let nFoot, nHeel;
    if (foot) {
      const dirFoot = rotToward(V.norm(V.sub(nKnee, nAnkle)), angle3(knee, ankle, foot), V.sub(foot, ankle));
      nFoot = V.add(nAnkle, V.mul(dirFoot, footLen));
      nHeel = V.add(nAnkle, V.mul(dirFoot, -footLen * 0.35));
    } else {
      nFoot = V.add(nAnkle, V.mul(dirShin, footLen));
      nHeel = nAnkle;
    }
    return { nKnee, nAnkle, nFoot, nHeel };
  };

  const legL = buildLeg('L', hpL, shL, p[23], p[25], p[27], p[31]);
  const legR = buildLeg('R', hpR, shR, p[24], p[26], p[28], p[32]);
  set(25, legL.nKnee); set(27, legL.nAnkle); set(31, legL.nFoot); set(29, legL.nHeel);
  set(26, legR.nKnee); set(28, legR.nAnkle); set(32, legR.nFoot); set(30, legR.nHeel);

  /* ---- 手臂：肩角 → 肘角 → 手 ---- */
  const buildArm = (side, S, H, elbow, wrist) => {
    const upperLen = V.len(V.sub(elbow, S));
    const foreLen = V.len(V.sub(wrist, elbow));
    const handLen = upperLen * 0.32;

    const base = V.norm(V.sub(H, S));                    // 肩 → 同侧髋
    const dirUpper = rotToward(base, T.shoulder[side], V.sub(elbow, S));
    const nElbow = V.add(S, V.mul(dirUpper, upperLen));

    const baseE = V.norm(V.sub(S, nElbow));              // 肘 → 肩
    const dirFore = rotToward(baseE, T.elbow[side], V.sub(wrist, elbow));
    const nWrist = V.add(nElbow, V.mul(dirFore, foreLen));
    const nHand = V.add(nWrist, V.mul(dirFore, handLen));

    return { nElbow, nWrist, nHand };
  };

  const armL = buildArm('L', shL, hpL, p[13], p[15]);
  const armR = buildArm('R', shR, hpR, p[14], p[16]);
  set(13, armL.nElbow); set(15, armL.nWrist); set(17, armL.nHand); set(19, armL.nHand);
  set(14, armR.nElbow); set(16, armR.nWrist); set(18, armR.nHand); set(20, armR.nHand);

  /* ---- 头：沿躯干方向延长颈部，尺寸取用户头部 ---- */
  const earL = p[7], earR = p[8], nose = p[0];
  const headC0 = earL && earR ? [(earL[0] + earR[0]) / 2, (earL[1] + earR[1]) / 2] : (nose || V.add(shC, V.mul(u, torsoLen * 0.35)));
  const neckLen = Math.max(V.len(V.sub(headC0, shC0)), torsoLen * 0.22);
  const headR = Math.max(
    earL && earR ? V.len(V.sub(earR, earL)) * 0.72 : 0,
    torsoLen * 0.22
  );
  const headC = V.add(shC, V.mul(u, neckLen));

  set(0, V.add(headC, V.mul(u, headR * 0.22)));          // 鼻尖
  if (earL) set(7, V.sub(headC, V.mul(r, headR * 0.62)));
  if (earR) set(8, V.add(headC, V.mul(r, headR * 0.62)));
  if (p[1]) set(1, V.add(headC, V.mul(r, -headR * 0.35))); // 左眼
  if (p[4]) set(4, V.add(headC, V.mul(r, headR * 0.35)));  // 右眼
  if (p[2]) set(2, V.add(headC, V.mul(r, -headR * 0.45)));
  if (p[5]) set(5, V.add(headC, V.mul(r, headR * 0.45)));
  if (p[3]) set(3, V.add(headC, V.mul(r, -headR * 0.72)));
  if (p[6]) set(6, V.add(headC, V.mul(r, headR * 0.72)));

  out.__head = { cx: headC[0], cy: headC[1], r: headR };
  return out;
}

/* ---------------- 绘制：半透明填充 + 描边的人形轮廓 ---------------- */
function hexToRgb(hex) {
  let h = String(hex || '#4db8ff').replace('#', '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  const n = parseInt(h, 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * 在 ctx 上画标准人形轮廓。
 * opts.mirror = true 表示画到“已镜像”的定格图上（与 paintSkeleton 约定一致）
 */
export function drawStandardSilhouette(ctx, lm, W, H, opts = {}) {
  if (!ctx || !lm || !W || !H) return;
  const mirror = opts.mirror !== false;
  const color = opts.color || '#4db8ff';
  const alpha = opts.alpha ?? 0.20;
  const strokeA = opts.outlineAlpha ?? 0.9;

  const X = (p) => (mirror ? 1 - p.x : p.x) * W;
  const Y = (p) => p.y * H;

  let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
  for (const i of HULL_PTS) {
    const p = lm[i]; if (!p) continue;
    const x = X(p), y = Y(p);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  if (!(maxX > minX && maxY > minY)) return;

  const bw = maxX - minX, bh = maxY - minY;
  const pad = 0.1;
  const x0 = Math.max(0, Math.floor(minX - bw * pad));
  const y0 = Math.max(0, Math.floor(minY - bh * pad));
  const x1 = Math.min(W, Math.ceil(maxX + bw * pad));
  const y1 = Math.min(H, Math.ceil(maxY + bh * pad));
  const cw = x1 - x0, ch = y1 - y0;
  if (cw < 10 || ch < 10) return;

  const Q = (i) => (lm[i] ? [X(lm[i]) - x0, Y(lm[i]) - y0] : null);

  /* 1) 在白底 mask 画布上拼出人体形状 */
  const sil = document.createElement('canvas');
  sil.width = cw; sil.height = ch;
  const g = sil.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.strokeStyle = '#fff';
  g.lineCap = 'round'; g.lineJoin = 'round';

  const bodyH = Math.max(1, bh);
  const armW = Math.max(6, bodyH * 0.05);
  const legW = Math.max(8, bodyH * 0.08);

  const s1 = Q(11), s2 = Q(12), h1 = Q(23), h2 = Q(24);

  // 躯干（梯形）
  if (s1 && s2 && h1 && h2) {
    g.beginPath();
    g.moveTo(s1[0], s1[1]); g.lineTo(s2[0], s2[1]);
    g.lineTo(h2[0], h2[1]); g.lineTo(h1[0], h1[1]);
    g.closePath(); g.fill();
  }

  // 手臂
  g.lineWidth = armW;
  for (const tri of [[11, 13, 15], [12, 14, 16]]) {
    const a = Q(tri[0]), b = Q(tri[1]), c = Q(tri[2]);
    if (!a || !b || !c) continue;
    g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.lineTo(c[0], c[1]); g.stroke();
  }
  // 手
  for (const [wi, hi] of [[15, 17], [16, 18]]) {
    const a = Q(wi), b = Q(hi);
    if (!a || !b) continue;
    g.lineWidth = armW * 0.95;
    g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.stroke();
  }

  // 腿
  g.lineWidth = legW;
  for (const tri of [[23, 25, 27], [24, 26, 28]]) {
    const a = Q(tri[0]), b = Q(tri[1]), c = Q(tri[2]);
    if (!a || !b || !c) continue;
    g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.lineTo(c[0], c[1]); g.stroke();
  }
  // 脚
  g.lineWidth = legW * 0.8;
  for (const [ai, fi] of [[27, 31], [28, 32]]) {
    const a = Q(ai), f = Q(fi);
    if (!a || !f) continue;
    g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(f[0], f[1]); g.stroke();
  }

  // 头 + 脖子
  const meta = lm.__head;
  let hc = null, hr = 0;
  if (meta) {
    hc = [ (mirror ? 1 - meta.cx : meta.cx) * W - x0, meta.cy * H - y0 ];
    hr = Math.max(meta.r * W * 0.9, bodyH * 0.06);
  } else {
    const e1 = Q(7), e2 = Q(8), nose = Q(0);
    if (e1 && e2) { hc = [(e1[0] + e2[0]) / 2, (e1[1] + e2[1]) / 2]; hr = Math.max(Math.hypot(e1[0] - e2[0], e1[1] - e2[1]) * 0.78, bodyH * 0.07); }
    else if (nose) { hc = nose; hr = bodyH * 0.09; }
  }
  if (hc && s1 && s2) {
    const neckX = (s1[0] + s2[0]) / 2, neckY = (s1[1] + s2[1]) / 2;
    g.lineWidth = Math.max(6, bodyH * 0.055);
    g.beginPath(); g.moveTo(neckX, neckY); g.lineTo(hc[0], hc[1]); g.stroke();
    g.beginPath();
    g.ellipse(hc[0], hc[1], hr * 0.82, hr, 0, 0, Math.PI * 2);
    g.fill();
  }

  /* 2) 读 alpha → 生成“半透明填充 + 实线描边”的彩色层 */
  const d = g.getImageData(0, 0, cw, ch).data;
  const mask = new Uint8Array(cw * ch);
  for (let i = 0; i < cw * ch; i++) mask[i] = d[i * 4 + 3] > 40 ? 1 : 0;

  const [cr, cg, cb] = hexToRgb(color);
  const out = document.createElement('canvas');
  out.width = cw; out.height = ch;
  const og = out.getContext('2d');
  const idata = og.createImageData(cw, ch);
  const od = idata.data;
  const fillA = Math.round(255 * alpha);
  const ringA = Math.round(255 * strokeA);

  // 内填充
  for (let i = 0; i < cw * ch; i++) {
    if (!mask[i]) continue;
    const o = i * 4;
    od[o] = cr; od[o + 1] = cg; od[o + 2] = cb; od[o + 3] = fillA;
  }

  // 边界描边（在原 mask 上判断，保证边界像素不被填充覆盖）
  const R = Math.max(2, Math.round(cw / 150));
  const isEdge = (x, y) => {
    const i = y * cw + x;
    if (!mask[i]) return false;
    return x === 0 || y === 0 || x === cw - 1 || y === ch - 1
      || !mask[i - 1] || !mask[i + 1] || !mask[i - cw] || !mask[i + cw];
  };
  for (let y = 1; y < ch - 1; y++) {
    for (let x = 1; x < cw - 1; x++) {
      if (!isEdge(x, y)) continue;
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          if (dx * dx + dy * dy > R * R) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
          const o = (ny * cw + nx) * 4;
          od[o] = cr; od[o + 1] = cg; od[o + 2] = cb; od[o + 3] = ringA;
        }
      }
    }
  }
  og.putImageData(idata, 0, 0);

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.drawImage(out, x0, y0);
  ctx.restore();
}
