/* =====================================================================
 * src/dbScore.js   —— 数据库评分标准层（pose_angle_standard）
 *
 * 数据源：
 *   GET  /pose/all        → 每个体式的 thresholds（joint_name / min_angle / max_angle / weight）
 *   POST /score/evaluate  → 后端 measure_joint + evaluate_pose 用 DB 区间算分（权威）
 *
 * 规则（与 main.py 的 evaluate_pose 一致）：
 *   - pose_angle_standard 每行 = 一个扣分项
 *   - min_angle ~ max_angle 之间不扣分
 *   - 超出：deduct = 100 * weight/Σweight * min(偏差° / DEDUCT_FULL_DEGREE, 1)
 *   - 总分 = 100 - Σdeduct
 *   - 等级：A 90-100 / B 80-89 / C 70-79 / D 60-69 / E <60
 * ===================================================================== */

export const DEDUCT_FULL_DEGREE = 20.0;

export const GRADE_TABLE = [
  { min: 90, grade: 'A', label: '优秀' },
  { min: 80, grade: 'B', label: '良好' },
  { min: 70, grade: 'C', label: '合格' },
  { min: 60, grade: 'D', label: '待改进' },
  { min: -1, grade: 'E', label: '不合格' },
];
export const GRADE_LABEL = { A: '优秀', B: '良好', C: '合格', D: '待改进', E: '不合格' };

export function gradeOf(score) {
  const s = Number(score) || 0;
  return GRADE_TABLE.find(g => s >= g.min);
}

/* ---------------- 接口地址 ----------------
 * 电脑本机调试（localhost / 127.0.0.1）：直连 FastAPI 的 8000 端口
 * 手机 / 局域网 / 内网穿透：走同源的 /api（由 server.py / server.js 反向代理到本机 8000）
 * 想手动指定：localStorage.setItem("apiBase", "http://x.x.x.x:8000")
 */
function defaultApiBase() {
  if (typeof location === 'undefined' || !location.hostname) return 'http://localhost:8000';
  const h = location.hostname;
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return `${location.protocol}//${h}:8000`;
  return `${location.origin}/api`;
}
let API_BASE = (() => {
  try {
    const saved = localStorage.getItem('apiBase');
    if (saved) return String(saved).replace(/\/+$/, '');
  } catch {}
  return defaultApiBase();
})();

export function setApiBase(base) { API_BASE = String(base).replace(/\/+$/, ''); }
export function getApiBase() { return API_BASE; }

/* ---------------- 标准表（GET /pose/all） ---------------- */
let standards = new Map();   // pose_id -> [{joint,min,max,weight}]
let nameIndex = new Map();   // pose_name -> pose_id

export function standardsOf(poseId) { return standards.get(Number(poseId)) || []; }
export function hasStandards() { return standards.size > 0; }

function normRow(r) {
  return {
    joint: String(r.joint_name ?? r.joint ?? r.name ?? '').trim(),
    min: Number(r.min_angle ?? r.min ?? 0),
    max: Number(r.max_angle ?? r.max ?? 180),
    weight: Number(r.weight ?? 1) || 1,
  };
}

export async function loadStandards(base) {
  if (base) setApiBase(base);
  const res = await fetch(API_BASE + '/pose/all');
  if (!res.ok) throw new Error('GET /pose/all -> ' + res.status);
  const json = await res.json();
  const list = Array.isArray(json) ? json : (json.data || json.poses || json.items || []);

  standards = new Map();
  nameIndex = new Map();
  for (const p of list) {
    const id = Number(p.pose_id ?? p.poseId ?? p.id);
    if (!Number.isFinite(id)) continue;
    const rows = p.thresholds || p.standards || p.angle_standards || p.rules || p.angle_standard || [];
    standards.set(id, (Array.isArray(rows) ? rows : []).map(normRow));

    const nm = String(p.pose_name ?? p.name ?? '').trim();
    if (nm) {
      nameIndex.set(nm, id);
      const short = nm.split(/[\s(（]/)[0];
      if (short) nameIndex.set(short, id);
    }
  }
  return standards;
}

/* 前端 POSES 里的体式 → 数据库 pose_id（按 dbId / id / pose_name 兜底匹配） */
export function dbIdOf(pose) {
  if (!pose) return null;
  const direct = pose.dbId ?? pose.poseId ?? pose.pose_id ?? pose.db_id;
  if (direct != null && Number.isFinite(Number(direct))) return Number(direct);

  const nm = String(pose.name ?? pose.poseName ?? pose.title ?? '').trim();
  if (!nm) return null;
  if (nameIndex.has(nm)) return nameIndex.get(nm);
  for (const [k, v] of nameIndex) {
    if (k && (nm === k || nm.includes(k) || k.includes(nm))) return v;
  }
  return null;
}

/* ---------------- 关键点转换 ---------------- */
export function toPoints(landmarks) {
  const arr = Array.isArray(landmarks)
    ? landmarks
    : (landmarks?.landmarks || landmarks?.keypoints || []);
  return arr.map(p => Array.isArray(p) ? [p[0], p[1]] : [p.x ?? p[0], p.y ?? p[1]]);
}

/* MediaPipe 33 → OpenPose 18（与 main.py 的 mpTo18 一致） */
export function mpTo18(pts) {
  if (!pts || pts.length < 33) return pts || [];
  const mid = (a, b) => [(pts[a][0] + pts[b][0]) / 2, (pts[a][1] + pts[b][1]) / 2];
  return [
    pts[0],                         // 0 鼻
    mid(11, 12),                    // 1 颈中点
    pts[12], pts[14], pts[16],      // 2/3/4 右肩肘腕
    pts[11], pts[13], pts[15],      // 5/6/7 左肩肘腕
    pts[24], pts[26], pts[28],      // 8/9/10 右髋膝踝
    pts[23], pts[25], pts[27],      // 11/12/13 左髋膝踝
    pts[2], pts[5], pts[7], pts[8], // 14/15 眼  16/17 耳
  ];
}

/* ---------------- POST /score/evaluate ---------------- */
const numOr = (v, d) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))) return Number(v);
  return d;
};

export function normalizeEval(raw) {
  const score = numOr(raw.score ?? raw.total_score ?? raw.total ?? raw.final_score, 0);
  const rawList = raw.results ?? raw.details ?? raw.items ?? raw.deductions ?? [];

  const results = rawList.map(r => {
    const value = numOr(r.value ?? r.angle ?? r.measured ?? r.current, null);
    const min = numOr(r.min_angle ?? r.min, null);
    const max = numOr(r.max_angle ?? r.max, null);
    const weight = numOr(r.weight, 1);
    const missing = r.missing === true || r.missing === 1;
    let dev = numOr(r.deviation ?? r.dev ?? r.diff, null);
    if (dev == null && value != null && min != null && max != null) {
      dev = value < min ? min - value : (value > max ? value - max : 0);
    }
    const deduct = numOr(r.deduct ?? r.loss ?? r.penalty ?? r.deduction, null);
    return {
      joint: String(r.joint_name ?? r.joint ?? r.name ?? '').trim(),
      value, min, max, weight, dev,
      deduct,
      missing,
      reason: r.reason ?? r.hint ?? r.message ?? '',
    };
  });

  /* 后端没给 deduct 时本地按 DB 规则补（仅展示用） */
  const totalW = results.reduce((a, r) => a + (r.weight || 1), 0) || 1;
  for (const r of results) {
    if (r.deduct == null) {
      r.deduct = (r.dev && r.dev > 0)
        ? 100 * (r.weight || 1) / totalW * Math.min(r.dev / DEDUCT_FULL_DEGREE, 1)
        : 0;
    }
  }

  const g = gradeOf(score);
  return {
    score,
    grade: raw.grade ?? g.grade,
    gradeLabel: raw.grade_label ?? raw.grade_name ?? g.label,
    feedback: raw.feedback ?? '',
    results,
    raw,
  };
}

export async function evaluateDb(pose, landmarks) {
  const poseId = dbIdOf(pose);
  if (poseId == null) throw new Error('该体式未匹配到数据库 pose_id：' + (pose?.name ?? pose?.poseName ?? '?'));

  const pts33 = toPoints(landmarks);
  const res = await fetch(API_BASE + '/score/evaluate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      pose_id: poseId,
      landmarks: pts33,        // 33 点（后端用 mpTo18 转）
      keypoints: mpTo18(pts33) // 18 点（兼容只收 keypoints 的写法）
    }),
  });
  if (!res.ok) throw new Error('POST /score/evaluate -> ' + res.status);
  const json = await res.json();
  // 后端统一包了一层 { code, data }，这里拆开再归一化
  const payload = (json && typeof json === 'object' && json.data && typeof json.data === 'object')
    ? json.data
    : json;
  return normalizeEval(payload);
}

/* ---------------- 扣分原因文案 ---------------- */
const HINTS = [
  [/膝/, '膝盖弯曲度不符合标准'],
  [/髋/, '髋部角度不符合标准，调整骨盆高度'],
  [/肩/, '肩关节角度不符合标准'],
  [/双臂/, '双臂夹角不符合标准'],
  [/脊柱/, '脊柱角度不符合标准'],
];

export function reasonText(r) {
  if (r.reason) return r.reason;
  if (r.missing) return `${r.joint} 关键点未识别，按半分计（扣 ${Number(r.deduct || 0).toFixed(1)} 分）`;
  if (r.value == null || r.min == null || r.max == null) {
    return `${r.joint} 不符合标准，扣 ${Number(r.deduct || 0).toFixed(1)} 分`;
  }
  const dev = r.value < r.min
    ? `偏小 ${Math.round(r.min - r.value)}°`
    : `偏大 ${Math.round(r.value - r.max)}°`;
  const hit = HINTS.find(([re]) => re.test(r.joint));
  return `${r.joint} 当前 ${Math.round(r.value)}°（标准 ${r.min}–${r.max}°）${dev}，`
    + `${hit ? hit[1] + '，' : ''}扣 ${Number(r.deduct || 0).toFixed(1)} 分`;
}

/* 给 takeSnapshot 用的扣分明细（按扣分降序） */
export function deductionsOf(e) {
  if (!e || !Array.isArray(e.results)) return [];
  return e.results
    .filter(r => (r.deduct ?? 0) > 0.05)
    .sort((a, b) => (b.deduct ?? 0) - (a.deduct ?? 0))
    .map(r => ({
      joint: r.joint,
      label: r.joint,          // 查看器里用 d.label
      value: r.value == null ? null : Math.round(r.value),
      min: r.min, max: r.max, weight: r.weight,
      dev: r.dev == null ? null : Math.round(r.dev),
      loss: Number((r.deduct ?? 0).toFixed(1)),
      missing: r.missing === true,
      reason: reasonText(r),
    }));
}

/* ---------------- 节流跑分器（tick 里调用） ---------------- */
export function createDbScorer({ intervalMs = 350 } = {}) {
  let inflight = false;
  let lastAt = -1e9;
  let latest = null;
  let latestPoseId = null;
  let lastError = null;

  return {
    get latest() { return latest; },
    get lastError() { return lastError; },
    reset() { latest = null; latestPoseId = null; lastAt = -1e9; lastError = null; },
    update(pose, landmarks, now = performance.now()) {
      const poseId = dbIdOf(pose);
      if (poseId == null) return null;
      if (latestPoseId !== poseId) { latest = null; latestPoseId = poseId; lastAt = -1e9; }
      if (inflight || now - lastAt < intervalMs) return latest;

      lastAt = now;
      inflight = true;
      evaluateDb(pose, landmarks)
        .then(r => { latest = { ...r, poseId, at: now }; lastError = null; })
        .catch(err => { lastError = err; console.warn('[dbScore] /score/evaluate 失败:', err); })
        .finally(() => { inflight = false; });

      return latest;
    },
  };
}


/* ---------- 全身入镜检查（v2） ---------- */
const BODY_JOINTS = [
  [11, '左肩'], [12, '右肩'], [23, '左髋'], [24, '右髋'],
  [25, '左膝'], [26, '右膝'], [27, '左踝'], [28, '右踝'],
];

export function coverageCheck(landmarks) {
  const arr = Array.isArray(landmarks) ? landmarks : (landmarks?.landmarks || []);
  const missing = [];
  for (const [i, name] of BODY_JOINTS) {
    const p = arr[i];
    if (!p) { missing.push(name); continue; }
    const x = Array.isArray(p) ? p[0] : p.x;
    const y = Array.isArray(p) ? p[1] : p.y;
    const vis = Array.isArray(p) ? 1 : (p.visibility ?? 1);
    if (vis < 0.5 || x < 0.01 || x > 0.99 || y < 0.01 || y > 0.99) missing.push(name);
  }
  const ratio = (BODY_JOINTS.length - missing.length) / BODY_JOINTS.length;
  return { ok: missing.length === 0, ratio, missing };
}


/* ---------- v4: 全部体式 DB 排名（自动切换用） ---------- */
let _rankAt = 0, _rankBusy = false, _rankList = [], _rankDoneAt = 0;

/**
 * 返回“上一次完成的”全动作 DB 排名（异步刷新，不阻塞）。
 * 每项：{ pose, poseId, score(0-100), grade, missing(缺失规则数), hit(达标规则占比) }
 */
export function dbRank(poses, landmarks, now = performance.now(), intervalMs = 500) {
  if (!_rankBusy && now - _rankAt >= intervalMs) {
    _rankAt = now;
    _rankBusy = true;
    const list = poses.slice();
    Promise.all(list.map(p =>
      evaluateDb(p, landmarks)
        .then(r => {
          const rows = r.results || [];
          const missing = rows.filter(x => x.missing).length;
          const hit = rows.length
            ? rows.filter(x => !x.missing && (x.deduct ?? 0) <= 0.05).length / rows.length
            : 0;
          return { pose: p, poseId: dbIdOf(p), score: r.score, grade: r.grade, missing, hit };
        })
        .catch(() => null)
    )).then(res => {
      _rankList = res.filter(Boolean).sort((a, b) => (b.score - a.score) || (a.missing - b.missing));
      _rankDoneAt = performance.now();
    }).finally(() => { _rankBusy = false; });
  }
  return _rankList;
}

export function dbRankAge(now = performance.now()) { return _rankDoneAt ? now - _rankDoneAt : Infinity; }
export function resetDbRank() { _rankAt = 0; _rankBusy = false; _rankList = []; _rankDoneAt = 0; }


/* ---------- v7: 后端体式识别 POST /pose/recognize（自动切换用） ----------
 * 返回 { best, top: [{ pose_id, pose_name, confidence }] }，confidence ∈ [0,1]。
 * 后端按每条规则的 _match_score（区间内=1，区间外 30° 线性衰减到 0）取平均，
 * 比逐体式算总分再比较更能区分“像不像这个动作”。
 */
export async function recognizeDb(landmarks) {
  const pts33 = toPoints(landmarks);
  const res = await fetch(API_BASE + '/pose/recognize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keypoints: mpTo18(pts33) }),
  });
  if (!res.ok) throw new Error('POST /pose/recognize -> ' + res.status);
  const json = await res.json();
  const data = (json && json.data && typeof json.data === 'object') ? json.data : json;
  return {
    best: data?.best ?? null,
    top: Array.isArray(data?.top) ? data.top : [],
  };
}

/** 节流调用 /pose/recognize：update() 立即返回上一次结果，不阻塞渲染 */
export function createPoseRecognizer({ intervalMs = 450 } = {}) {
  let inflight = false, lastAt = -1e9, latest = null, lastError = null;
  return {
    get latest() { return latest; },
    get lastError() { return lastError; },
    reset() { inflight = false; lastAt = -1e9; latest = null; lastError = null; },
    update(landmarks, now = performance.now()) {
      if (inflight || now - lastAt < intervalMs) return latest;
      lastAt = now;
      inflight = true;
      recognizeDb(landmarks)
        .then(r => { latest = { ...r, at: now }; lastError = null; })
        .catch(e => { lastError = e; console.warn('[dbScore] /pose/recognize 失败:', e); })
        .finally(() => { inflight = false; });
      return latest;
    },
  };
}


/* ---------- v5/v7: 定格图上的角度分析标注（自动避让、不重叠） ---------- */
function _ang3(a, b, c) {
  const v1 = [a[0] - b[0], a[1] - b[1]];
  const v2 = [c[0] - b[0], c[1] - b[1]];
  const m = Math.hypot(v1[0], v1[1]) * Math.hypot(v2[0], v2[1]) || 1e-6;
  return Math.acos(Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / m))) * 180 / Math.PI;
}

/**
 * 在定格图上标注每个 DB 规则的角度：
 *   - 关节圆点 + 文字框（关节名、实测值、标准区间）
 *   - 达标绿色 / 超标红色
 *   - 文字框自动避让，不互相压住，也不出画面
 * 注意：定格图是镜像画面，这里的屏幕坐标用 (1 - x) * W 换算。
 */
export function drawAngleAnalysis(ctx, landmarks, W, H, evalResult) {
  if (!ctx || !landmarks || !evalResult || !Array.isArray(evalResult.results) || !evalResult.results.length) return;

  const pts = toPoints(landmarks);
  const P = (i) => (pts[i] ? [pts[i][0], pts[i][1]] : null);
  const sx = (p) => (1 - p[0]) * W;
  const sy = (p) => p[1] * H;

  /* 从候选关节里挑与实测角度最接近的那个（例如 前腿膝关节 → 弯得更深的那个膝盖） */
  const pick = (cands, value) => {
    let best = null, bd = 1e9;
    for (const [ai, tri] of cands) {
      const a = P(tri[0]), b = P(tri[1]), c = P(tri[2]);
      if (!a || !b || !c) continue;
      const v = _ang3(a, b, c);
      const d = Math.min(Math.abs(v - value), Math.abs(180 - v - value));
      if (d < bd) { bd = d; best = P(ai); }
    }
    return best;
  };
  const mid = (a, b) => (a && b ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] : (a || b));

  /* 1) 为每条规则找锚点 */
  const anchors = [];
  for (const r of evalResult.results) {
    if (r.value == null) continue;
    const j = String(r.joint || '');
    let anchor = null;

    if (/膝/.test(j)) {
      anchor = pick([[25, [23, 25, 27]], [26, [24, 26, 28]]], r.value);
    } else if (/髋/.test(j)) {
      anchor = pick([[23, [11, 23, 25]], [24, [12, 24, 26]]], r.value);
    } else if (/双臂|臂/.test(j)) {
      anchor = mid(P(11), P(12));                    // 颈/肩中点
    } else if (/脊柱|躯干/.test(j)) {
      anchor = mid(mid(P(11), P(12)), mid(P(23), P(24))); // 躯干中点
    } else if (/肩/.test(j)) {
      anchor = pick([[11, [13, 11, 23]], [12, [14, 12, 24]]], r.value);
    }
    if (!anchor) continue;
    anchors.push({ r, j, x: sx(anchor), y: sy(anchor) });
  }
  if (!anchors.length) return;

  /* 2) 计算每个文字框的尺寸 */
  const fs = Math.max(15, Math.round(W * 0.015));
  const fontMain = `bold ${fs}px "Microsoft YaHei", "PingFang SC", sans-serif`;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);   // 屏幕坐标绘制，不受镜像变换影响
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";

  for (const it of anchors) {
    ctx.font = fontMain;
    it.main = `${it.j} ${Math.round(it.r.value)}°`;
    it.sub = ` (${it.r.min}–${it.r.max}°)`;
    it.ok = (it.r.deduct ?? 0) <= 0.05 && !it.r.missing;
    it.w = ctx.measureText(it.main).width + ctx.measureText(it.sub).width + 18;
    it.h = fs * 1.7;
  }

  /* 3) 放置文字框：优先右侧 → 左侧 → 上方 → 下方，重叠就继续挪 */
  const boxes = [];
  const hit = (b) => boxes.some(o => !(b.x + b.w < o.x || o.x + o.w < b.x || b.y + b.h < o.y || o.y + o.h < b.y));
  const clampX = (x, w) => Math.max(4, Math.min(W - w - 4, x));
  const clampY = (y, h) => Math.max(4, Math.min(H - h - 4, y));
  const gap = 14;

  for (const it of anchors) {
    const w = it.w, h = it.h;
    const tries = [
      [it.x + gap, it.y - h / 2],
      [it.x - w - gap, it.y - h / 2],
      [it.x - w / 2, it.y - h - gap],
      [it.x - w / 2, it.y + gap],
      [it.x + gap, it.y - h - gap / 2],
      [it.x - w - gap, it.y - h - gap / 2],
      [it.x + gap, it.y + gap / 2],
      [it.x - w - gap, it.y + gap / 2],
    ];
    let box = null;
    for (const [bx, by] of tries) {
      const b = { x: clampX(bx, w), y: clampY(by, h), w, h };
      if (!hit(b)) { box = b; break; }
    }
    if (!box) {
      // 所有候选位都被占了：在正下方依次下移
      let by = it.y + gap;
      for (let k = 0; k < 12; k++) {
        const b = { x: clampX(it.x - w / 2, w), y: clampY(by, h), w, h };
        if (!hit(b)) { box = b; break; }
        by += h + 4;
      }
      if (!box) box = { x: clampX(it.x + gap, w), y: clampY(it.y - h / 2, h), w, h };
    }
    boxes.push(box);
    it.box = box;
  }

  /* 4) 绘制：关节圆点 → 引线 → 文字框 */
  for (const it of anchors) {
    const b = it.box;
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const color = it.ok ? "#3ddc97" : "#ff5d5d";

    // 引线
    ctx.strokeStyle = it.ok ? "rgba(61,220,151,.55)" : "rgba(255,93,93,.6)";
    ctx.lineWidth = Math.max(1, W / 900);
    ctx.beginPath();
    ctx.moveTo(it.x, it.y);
    const lx = Math.max(b.x, Math.min(b.x + b.w, it.x));
    const ly = Math.max(b.y, Math.min(b.y + b.h, it.y));
    ctx.lineTo(lx, ly);
    ctx.stroke();

    // 关节圆点
    const rr = Math.max(4, fs * 0.32);
    ctx.beginPath();
    ctx.arc(it.x, it.y, rr, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "rgba(0,0,0,.55)";
    ctx.stroke();

    // 文字底框
    const r = fs * 0.35;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(b.x, b.y, b.w, b.h, r);
    else ctx.rect(b.x, b.y, b.w, b.h);
    ctx.fillStyle = "rgba(10,16,22,.82)";
    ctx.fill();
    ctx.strokeStyle = it.ok ? "rgba(61,220,151,.55)" : "rgba(255,93,93,.6)";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // 文字
    ctx.font = fontMain;
    ctx.fillStyle = color;
    ctx.fillText(it.main, b.x + 9, cy);
    const mw = ctx.measureText(it.main).width;
    ctx.fillStyle = "rgba(230,238,247,.78)";
    ctx.fillText(it.sub, b.x + 9 + mw, cy);
  }
  ctx.restore();
}
