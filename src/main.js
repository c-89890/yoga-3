import { unlockVoice, preloadVoice, cue, sayPhrase, stopVoice } from "./voice.js";
import { createPoseLandmarker, openCamera } from "./pose.js";
import { POSES } from "./poses.js";
import { LandmarkSmoother, Ema, repairLandmarks } from "./smoothing.js";
import { evaluate } from "./scorer.js";
import { loadStandards, createDbScorer, dbIdOf, deductionsOf, reasonText, coverageCheck, createPoseRecognizer, drawAngleAnalysis } from './dbScore.js';
import { Overlay, paintSkeleton } from "./overlay.js";
import { CastSender } from "./cast.js";
import { connectHeartRate, bleSupported } from "./ble.js";
import { VoiceCoach } from "./speech.js";
import { SnapshotBook } from "./history.js";
import {
  currentUser, logout, submitPractice, fetchHistory,
  updateProfile, changePassword
} from "./api.js";

const $ = (id) => document.getElementById(id);

const me = currentUser();
if (!me) { location.replace("./login.html"); throw new Error("未登录"); }

/* ---------------- 等级判定 ---------------- */
function gradeOf(score) {
  const s = Number(score) || 0;
  const table = [[90, 'A', '优秀'], [80, 'B', '良好'], [70, 'C', '合格'], [60, 'D', '待改进'], [-1, 'E', '不合格']];
  const hit = table.find(([m]) => s >= m) || table[table.length - 1];
  const g = hit[1], label = hit[2];
  const out = new String(g);   // 当字符串用 → 'A'
  out.grade = g; out.letter = g; out.label = label; out.text = label; out.g = g;
  out.toString = () => g; out.valueOf = () => g;
  return out;
}

/* ---------------- 主题 ---------------- */
const THEMES = {
  forest: { label: "森林绿", bg:"#071510", card:"#0d2018", line:"#1b3a2c", fg:"#dff3e8", dim:"#7fa694",
    ok:"#3ddc97", warn:"#ffb020", bad:"#ff5d5d", gradA:"#1f6f4a", gradB:"#2fae74",
    stage:"#ffffff", splash:"rgba(7,21,16,.94)", hud:"rgba(7,21,16,.62)",
    cueBg:"rgba(255,176,32,.16)", cueFg:"#ffdca8", cueBorder:"#ffb020", overlay:"rgba(3,8,6,.78)" },
  ocean: { label: "深海蓝", bg:"#061422", card:"#0b2233", line:"#183c58", fg:"#dcecf8", dim:"#7fa0b8",
    ok:"#4db8ff", warn:"#ffc457", bad:"#ff6b6b", gradA:"#155a8a", gradB:"#2f8fd0",
    stage:"#ffffff", splash:"rgba(6,20,34,.94)", hud:"rgba(6,20,34,.62)",
    cueBg:"rgba(77,184,255,.16)", cueFg:"#bfe4ff", cueBorder:"#4db8ff", overlay:"rgba(3,9,16,.78)" },
  violet: { label: "暮光紫", bg:"#12091f", card:"#1d1230", line:"#362453", fg:"#eee6ff", dim:"#a493c4",
    ok:"#b18cff", warn:"#ffc457", bad:"#ff6b8b", gradA:"#5a3d9a", gradB:"#8b6fd6",
    stage:"#ffffff", splash:"rgba(18,9,31,.94)", hud:"rgba(18,9,31,.62)",
    cueBg:"rgba(177,140,255,.16)", cueFg:"#e0d2ff", cueBorder:"#b18cff", overlay:"rgba(8,4,15,.78)" },
  sunset: { label: "落日橙", bg:"#170d07", card:"#251407", line:"#472a12", fg:"#fbecdf", dim:"#c0a08a",
    ok:"#ff9f5a", warn:"#ffc457", bad:"#ff6b6b", gradA:"#8a4a1f", gradB:"#d07a3a",
    stage:"#ffffff", splash:"rgba(23,13,7,.94)", hud:"rgba(23,13,7,.62)",
    cueBg:"rgba(255,159,90,.16)", cueFg:"#ffd9b8", cueBorder:"#ff9f5a", overlay:"rgba(10,6,3,.78)" },
  mono: { label: "石墨灰", bg:"#101215", card:"#1b1f24", line:"#333a42", fg:"#e8ecf1", dim:"#94a0ad",
    ok:"#c8d3e0", warn:"#f0c060", bad:"#ff7070", gradA:"#3a4553", gradB:"#5d6b7d",
    stage:"#ffffff", splash:"rgba(16,18,21,.94)", hud:"rgba(16,18,21,.62)",
    cueBg:"rgba(200,211,224,.16)", cueFg:"#dbe4ee", cueBorder:"#c8d3e0", overlay:"rgba(6,7,9,.78)" },
  light: { label: "白昼", bg:"#eef2f7", card:"#ffffff", line:"#d2dce8", fg:"#16202d", dim:"#5d6f84",
    ok:"#0f9d63", warn:"#c07d00", bad:"#d83a3a", gradA:"#1f8f5f", gradB:"#3ddc97",
    stage:"#ffffff", splash:"rgba(255,255,255,.96)", hud:"rgba(255,255,255,.85)",
    cueBg:"rgba(192,125,0,.12)", cueFg:"#8a5a00", cueBorder:"#c07d00", overlay:"rgba(230,236,244,.85)" }
};

function applyTheme(name) {
  const t = THEMES[name] || THEMES.forest;
  const r = document.documentElement.style;
  const set = (k, v) => r.setProperty(k, v);
  set("--bg", t.bg); set("--card", t.card); set("--line", t.line);
  set("--fg", t.fg); set("--dim", t.dim); set("--ok", t.ok);
  set("--warn", t.warn); set("--bad", t.bad);
  set("--grad-a", t.gradA); set("--grad-b", t.gradB);
  set("--stage", t.stage); set("--splash", t.splash); set("--hud", t.hud);
  set("--cue-bg", t.cueBg); set("--cue-fg", t.cueFg); set("--cue-border", t.cueBorder);
  set("--overlay", t.overlay);
  localStorage.setItem("theme", name);
  document.querySelectorAll(".swatch").forEach(el => {
    el.classList.toggle("active", el.dataset.theme === name);
  });
}

function buildSwatches() {
  const box = $("swatches");
  const cur = localStorage.getItem("theme") || "forest";
  box.innerHTML = Object.entries(THEMES).map(([k, t]) => `
    <div class="swatch ${k === cur ? "active" : ""}" data-theme="${k}"
      style="background:linear-gradient(135deg,${t.gradA},${t.gradB})"
      title="${t.label}"><span>${t.label}</span></div>`).join("");
  box.querySelectorAll(".swatch").forEach(el => {
    el.addEventListener("click", () => applyTheme(el.dataset.theme));
  });
}

applyTheme(localStorage.getItem("theme") || "forest");
buildSwatches();

/* ---------------- 显示选项 ---------------- */
let showScore = localStorage.getItem("showScore") !== "0";
let showPoseCard = localStorage.getItem("showPoseCard") !== "0";
let autoPose = true;                      // 兼容旧变量：switchMode === "auto" 时为 true
let switchMode = localStorage.getItem("switchMode") || "";
if (!["auto", "hint", "off"].includes(switchMode)) {
  switchMode = ((localStorage.getItem("autoPoseSwitch") ?? localStorage.getItem("autoPose")) !== "0") ? "auto" : "hint";
}
autoPose = switchMode === "auto";
let showSkeleton = localStorage.getItem("showSkeleton") !== "0";
let showContour = localStorage.getItem("showContour") === "1";
let lineStyle = localStorage.getItem("lineStyle") || "solid";
let lineColor = localStorage.getItem("lineColor") || "#3ddc97";

function applyVisibility() {
  $("hud").style.display = showScore ? "" : "none";
  $("poseCard").hidden = !showPoseCard;
  $("showScore").checked = showScore;
  $("showPoseCard").checked = showPoseCard;
  $("autoPoseSwitch").checked = autoPose;
  if ($("switchMode")) $("switchMode").value = switchMode;
  $("showSkeleton").checked = showSkeleton;
  $("showContour").checked = showContour;
}

function bindSwitch(id, setter) {
  $(id).addEventListener("change", (e) => {
    setter(e.target.checked);
    localStorage.setItem(id, e.target.checked ? "1" : "0");
    applyVisibility();
  });
}

bindSwitch("showScore", v => showScore = v);
bindSwitch("showPoseCard", v => showPoseCard = v);
bindSwitch("autoPoseSwitch", v => {
  switchMode = v ? "auto" : "hint";
  autoPose = v;
  localStorage.setItem("switchMode", switchMode);
});
if ($("switchMode")) {
  $("switchMode").addEventListener("change", (e) => {
    switchMode = e.target.value;
    autoPose = switchMode === "auto";
    localStorage.setItem("switchMode", switchMode);
    localStorage.setItem("autoPoseSwitch", autoPose ? "1" : "0");
    applyVisibility();
  });
}
bindSwitch("showSkeleton", v => showSkeleton = v);
bindSwitch("showContour", v => showContour = v);

/* ---------------- 线型/颜色 ---------------- */
const LINE_COLORS = ["#3ddc97", "#4db8ff", "#b18cff", "#ff9f5a", "#ffffff", "#ffd166"];

function buildLineColors() {
  const box = $("lineColors");
  box.innerHTML = LINE_COLORS.map(c => `
    <button type="button" class="cbtn ${c === lineColor ? "on" : ""}" data-color="${c}"
      style="background:${c}"></button>`).join("")
    + `<input type="color" id="lineColorPick" value="${lineColor}">`;

  box.querySelectorAll(".cbtn").forEach(el => {
    el.addEventListener("click", () => {
      lineColor = el.dataset.color;
      localStorage.setItem("lineColor", lineColor);
      $("lineColorPick").value = lineColor;
      box.querySelectorAll(".cbtn").forEach(x => x.classList.toggle("on", x.dataset.color === lineColor));
    });
  });

  $("lineColorPick").addEventListener("input", (e) => {
    lineColor = e.target.value;
    localStorage.setItem("lineColor", lineColor);
    box.querySelectorAll(".cbtn").forEach(x => x.classList.toggle("on", x.dataset.color === lineColor));
  });
}

function buildLineStyle() {
  const seg = $("lineStyleSeg");
  seg.querySelectorAll("button").forEach(b => {
    b.classList.toggle("on", b.dataset.style === lineStyle);
    b.addEventListener("click", () => {
      lineStyle = b.dataset.style;
      localStorage.setItem("lineStyle", lineStyle);
      seg.querySelectorAll("button").forEach(x => x.classList.toggle("on", x.dataset.style === lineStyle));
    });
  });
}

buildLineColors();
buildLineStyle();

/* ---------------- 头像 ---------------- */
function setAvatar(dataUrl) {
  const el = $("avatar"), lg = $("avatarLg");
  const initial = (me.nick_name || me.username || "U").slice(0, 1).toUpperCase();
  [el, lg].forEach(node => {
    if (!node) return;
    if (dataUrl) { node.style.backgroundImage = `url(${dataUrl})`; node.textContent = ""; }
    else { node.style.backgroundImage = "none"; node.textContent = initial; }
  });
}
setAvatar(localStorage.getItem("avatar") || "");

function resizeImage(file, size = 160) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const c = document.createElement("canvas");
      const s = Math.min(img.width, img.height);
      c.width = c.height = size;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL("image/jpeg", 0.85));
    };
    img.onerror = reject;
    img.src = url;
  });
}

$("pickAvatar").addEventListener("click", () => $("avatarFile").click());
$("avatarFile").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const dataUrl = await resizeImage(file);
    localStorage.setItem("avatar", dataUrl);
    setAvatar(dataUrl);
    toast("头像已更新");
  } catch { toast("图片处理失败"); }
  e.target.value = "";
});
$("removeAvatar").addEventListener("click", () => {
  localStorage.removeItem("avatar");
  setAvatar("");
  toast("头像已移除");
});

/* ---------------- 用户区 ---------------- */
$("userName").textContent = me.nick_name || me.username;

$("logoutBtn").addEventListener("click", () => {
  if (!confirm("退出登录？")) return;
  logout();
  location.replace("./login.html");
});

/* ---------------- 个人资料 ---------------- */
const pm = $("profileModal");

$("profileBtn").addEventListener("click", () => {
  const u = currentUser() || {};
  $("pNick").value = u.nick_name || "";
  $("pGender").value = u.gender || "F";
  $("pAge").value = u.age ?? "";
  $("pHeight").value = u.height ?? "";
  $("pWeight").value = u.weight ?? "";
  $("pOld").value = "";
  $("pNew").value = "";
  applyVisibility();
  pm.hidden = false;
});

$("profileClose").addEventListener("click", () => { pm.hidden = true; });

$("saveProfile").addEventListener("click", async () => {
  const patch = {};
  const nick = $("pNick").value.trim();
  if (nick) patch.nick_name = nick;
  patch.gender = $("pGender").value;
  if ($("pAge").value) patch.age = Number($("pAge").value);
  if ($("pHeight").value) patch.height = Number($("pHeight").value);
  if ($("pWeight").value) patch.weight = Number($("pWeight").value);

  try {
    const merged = await updateProfile(patch);
    $("userName").textContent = merged.nick_name || merged.username;
    if (patch.nick_name && !localStorage.getItem("avatar")) setAvatar("");
    toast("资料已保存");
    pm.hidden = true;
  } catch (e) {
    toast("保存失败：" + e.message);
  }
});

$("savePass").addEventListener("click", async () => {
  const n = $("pNew").value;
  if (!n) { toast("请输入新密码"); return; }
  if (n.length < 6) { toast("新密码至少 6 位"); return; }
  try {
    await changePassword(n);
    toast("密码已修改");
    $("pOld").value = "";
    $("pNew").value = "";
  } catch (e) {
    toast("修改失败：" + e.message);
  }
});

/* ---------------- DOM ---------------- */
const video = $("video"), canvas = $("overlay");
const splash = $("splash"), splashHint = $("splashHint"), startBtn = $("startBtn");
const poseSelect = $("poseSelect"), qualitySel = $("qualitySel");
const gradeEl = $("grade"), scoreEl = $("score"), cuesEl = $("cues");
const holdEl = $("hold"), fpsEl = $("fps"), ruleList = $("ruleList");
const hrBox = $("hrBox"), hrEl = $("hr");
const statLine = $("statLine"), suggestEl = $("suggest");
const gallery = $("gallery"), galleryList = $("galleryList");

const overlay = new Overlay(canvas);
const overlayCtx = canvas.getContext("2d");
const cast = new CastSender();
const voice = new VoiceCoach({ rate: 1.05 });
const snaps = new SnapshotBook();
const fullCache = new Map();

const QUALITY = {
  speed:    { quality: "lite", width: 640,  height: 480, fps: 20, strict: 1.25 },
  balanced: { quality: "lite", width: 960,  height: 540, fps: 24, strict: 1.0 },
  accurate: { quality: "lite", width: 1280, height: 720, fps: 15, strict: 0.85 }
};

const state = {
  dbScorer: null,
  dbScore: null,
  running: false, landmarker: null, stream: null, facing: "user",
  pose: POSES[0], quality: "balanced",
  smoother: new LandmarkSmoother(), ema: new Ema(0.4),
  frameInterval: 1000 / 24, lastDetectAt: 0, lastVideoTime: -1,
  hold: 0, lastTick: 0,
  voiceOn: true, lastVoiceAt: 0,
  suggest: null,
  last: null, scores: [], startedAt: 0,
  lastAutoSwitch: 0, manualUntil: 0,
  posEma: new Map(),
  shownLm: null, lmAt: 0,
  bodyFacing: "front"
};

/* ---------------- 骨骼点自适应平滑：动得快跟得紧，静止时才压抖 ---------------- */
function adaptiveSmooth(lm, now) {
  const prev = state.shownLm;
  if (!prev || prev.length !== lm.length) {
    state.shownLm = lm.map(p => ({ ...p }));
    state.lmAt = now;
    return state.shownLm;
  }
  const dt = Math.max(1, now - state.lmAt);
  state.lmAt = now;
  const k = 16.7 / dt;
  const out = lm.map((p, i) => {
    const q = prev[i];
    const jump = Math.hypot(p.x - q.x, p.y - q.y);
    const a = Math.min(0.95, Math.max(0.18, 0.18 + jump * 22 * k));
    return {
      ...p,
      x: q.x + (p.x - q.x) * a,
      y: q.y + (p.y - q.y) * a,
      z: (q.z ?? 0) + ((p.z ?? 0) - (q.z ?? 0)) * a
    };
  });
  state.shownLm = out;
  return out;
}

/* ---------------- 朝向判断 ---------------- */
function detectFacing(lm) {
  const sw = Math.abs(lm[11].x - lm[12].x);
  const hw = Math.abs(lm[23].x - lm[24].x);
  const torsoH = Math.abs((lm[11].y + lm[12].y) / 2 - (lm[23].y + lm[24].y) / 2);
  const ratio = ((sw + hw) / 2) / Math.max(0.01, torsoH);
  return ratio > 0.55 ? "front" : "side";
}

/* ---------------- 体型比例 ---------------- */
const HULL_PTS = [0, 11,12,13,14,15,16, 23,24,25,26,27,28, 29,30,31,32];

function bodyShape(lm) {
  let minY = 1, maxY = 0;
  for (const i of HULL_PTS) {
    const p = lm[i]; if (!p) continue;
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  const total = Math.max(0.01, maxY - minY);
  const shoulderW = Math.abs(lm[11].x - lm[12].x);
  const legH = Math.abs((lm[27].y + lm[28].y) / 2 - (lm[23].y + lm[24].y) / 2);
  const torsoH = Math.abs((lm[11].y + lm[12].y) / 2 - (lm[23].y + lm[24].y) / 2);
  return {
    shoulderRatio: +(shoulderW / total).toFixed(2),
    legRatio: +(legH / total).toFixed(2),
    torsoRatio: +(torsoH / total).toFixed(2)
  };
}

/* ---------------- 右上角动作要点卡 / 参考图 ---------------- */
const poseImgCache = {};

function loadPoseImage(id) {
  if (poseImgCache[id]) return poseImgCache[id];
  const img = new Image();
  img.onload = () => {
    // 图片加载完成后再刷一次当前动作卡（初始 updatePoseCard 早于图片加载完成）
    if (state.pose?.id === id) updatePoseCard();
  };
  img.src = `./assets/poses/${id}.png`;
  poseImgCache[id] = img;
  return img;
}

function preloadPoseImages() {
  POSES.forEach((p) => loadPoseImage(p.id));
}

function getRefImage() {
  const im = loadPoseImage(state.pose.id);
  return (im.complete && im.naturalWidth) ? im : null;
}

function updatePoseCard() {
  const p = state.pose;
  $("poseCardName").textContent = p.name;
  $("poseCardTips").innerHTML = p.rules.map(r => `<li>${r.label}</li>`).join("");

  const img = $("poseImg");
  const src = `./assets/poses/${p.id}.png`;
  const im = loadPoseImage(p.id);
  if (im.complete && im.naturalWidth) {
    if (img.getAttribute("src") !== src) img.setAttribute("src", src);
    img.style.display = "block";
  } else {
    img.style.display = "none";   // 还在加载，onload 后会再次调用 updatePoseCard
  }
}

/* ---------------- 自动切换动作：DB识别 + 本地模板融合评分 ----------------
 * 每一轮（250ms）给所有体式算一个 0~1 的综合相似度：
 *   后端 /pose/recognize 有结果时：0.6 × DB置信度 + 0.4 × 本地模板得分
 *   后端不可用 / 该体式没有DB标准时：只用本地模板得分
 * 取最高分作为候选，满足 门槛 + 领先当前 + 连续确认 + 冷却 才切换。
 * 用户可在面板里选择模式：auto（自动切）/ hint（仅提示）/ off（关闭）。
 */
const SWITCH_EVAL = {
  everyMs: 250,        // 评估间隔
  minScore: 0.42,      // 候选综合相似度门槛（0~1）
  margin: 0.08,        // 候选要比当前体式高 0.08 才考虑切换
  holdMs: 800,         // 连续确认 0.8 秒才切
  cooldownMs: 2000,    // 切换后 2 秒冷却
  manualGraceMs: 3000, // 手动选动作后 3 秒内不自动切
  minCoverage: 0.5,    // 8 个核心点至少 4 个可见才参与自动切换
  smooth: 0.4          // 每个体式相似度的平滑系数
};
const AUTO_SWITCH = { everyMs: SWITCH_EVAL.everyMs, manualGraceMs: SWITCH_EVAL.manualGraceMs };

const autoSwitch = { candId: null, candSince: 0, nextAt: 0, lastSwitch: 0 };
const recognizer = createPoseRecognizer({ intervalMs: 450 });

/* 数据库 pose_id → 前端体式（数据库只有 1~8 号体式，战士二/幻椅式无 DB 标准，走本地模板分） */
const poseByDbId = new Map();
for (const p of POSES) {
  const id = dbIdOf(p);
  if (id != null && !poseByDbId.has(id)) poseByDbId.set(id, p);
}

/* 给每个体式算综合相似度 */
function computeSwitchRows(now, lm) {
  const rec = recognizer.update(lm, now);   // 节流请求，返回上一次的识别结果（可能为 null）
  const dbConf = new Map();
  if (rec && Array.isArray(rec.top)) {
    for (const t of rec.top) {
      const p = poseByDbId.get(Number(t.pose_id));
      if (p) dbConf.set(p.id, Math.max(0, Math.min(1, Number(t.confidence) || 0)));
    }
  }
  const hasDb = dbConf.size > 0;

  const rows = [];
  for (const p of POSES) {
    let local = 0, coverage = 0;
    try {
      const o = evaluate(p, lm, { strict: 0.9 });
      const rs = o.results || [];
      let wAll = 0, wSeen = 0;
      for (const r of rs) {
        const w = r.rule?.weight ?? 1;
        wAll += w;
        if (!r.missing) wSeen += w;
      }
      coverage = wAll ? wSeen / wAll : 0;
      local = Number(o.score) || 0;
    } catch {}

    const c = dbConf.get(p.id);
    const fused = (hasDb && c != null) ? (0.6 * c + 0.4 * local) : local;
    const old = state.posEma.get(p.id);
    const s = old == null ? fused : old + (fused - old) * SWITCH_EVAL.smooth;
    state.posEma.set(p.id, s);
    rows.push({ pose: p, score: s, local, db: c ?? null, coverage });
  }
  rows.sort((a, b) => b.score - a.score);
  return { rows, hasDb };
}

const recogBadge = $("recogBadge");
function showSwitchStatus(text, suggestPose = null) {
  suggestEl.hidden = false;
  suggestEl.textContent = text;
  state.suggest = suggestPose;
  if (recogBadge) { recogBadge.hidden = false; recogBadge.textContent = "自动切换 · " + text; }
}

function evaluateAutoSwitch(now, lm) {
  if (switchMode === "off") { hideSuggest(); autoSwitch.candId = null; autoSwitch.candSince = 0; return; }
  if (now < state.manualUntil) { autoSwitch.candId = null; autoSwitch.candSince = 0; return; }

  const cov = state.bodyCoverage;
  const covRatio = cov?.ratio ?? 0;
  if (covRatio < SWITCH_EVAL.minCoverage) {
    autoSwitch.candId = null; autoSwitch.candSince = 0;
    const miss = (cov?.missing || []).slice(0, 6).join("、") || "下半身";
    showSwitchStatus(`等待全身入镜：可见 ${Math.round(covRatio * 100)}%（缺：${miss}）—— 请后退或调低摄像头`);
    return;
  }

  const { rows, hasDb } = computeSwitchRows(now, lm);
  const curId = state.pose.id;
  const cur = rows.find(r => r.pose.id === curId);
  const top = rows[0];
  const curScore = cur ? cur.score : 0;
  const shortName = (p) => p.name.split(" ")[0];

  const ok = top
    && top.pose.id !== curId
    && top.score >= SWITCH_EVAL.minScore
    && (!cur || top.score - curScore >= SWITCH_EVAL.margin);

  const status = `识别：${top ? shortName(top.pose) + " " + Math.round(top.score * 100) : "—"}`
    + (hasDb ? "（DB+模板）" : "（模板）")
    + ` · 当前 ${shortName(state.pose)} ${Math.round(curScore * 100)}`;

  if (!ok) {
    autoSwitch.candId = null; autoSwitch.candSince = 0;
    if (switchMode === "auto") showSwitchStatus(status);
    else hideSuggest();
    return;
  }

  if (switchMode === "hint") {
    showSwitchStatus(`看起来你在做「${top.pose.name}」（${Math.round(top.score * 100)} 分）—— 点这里切换`, top.pose);
    return;
  }

  /* ===== auto：门槛 + 领先 + 持续确认 + 冷却 ===== */
  if (now - autoSwitch.lastSwitch < SWITCH_EVAL.cooldownMs) {
    autoSwitch.candId = null; autoSwitch.candSince = 0;
    showSwitchStatus(status + " · 冷却中");
    return;
  }
  if (autoSwitch.candId !== top.pose.id) {
    autoSwitch.candId = top.pose.id;
    autoSwitch.candSince = now;
  }
  const held = now - autoSwitch.candSince;
  const pct = Math.min(100, Math.round((held / SWITCH_EVAL.holdMs) * 100));
  showSwitchStatus(`即将切换到「${shortName(top.pose)}」（${Math.round(top.score * 100)} 分）确认中 ${pct}%`);
  if (held < SWITCH_EVAL.holdMs) return;

  autoSwitch.lastSwitch = now;
  autoSwitch.candId = null; autoSwitch.candSince = 0;
  switchPose(top.pose, true);
}

/* ---------------- 切换动作 ---------------- */
function switchPose(p, byAuto = false) {
  state.pose = p;
  poseSelect.value = String(POSES.indexOf(p));
  state.smoother.reset(); state.ema.reset();
  state.shownLm = null; state.lmAt = 0;
  state.hold = 0; state.scores = [];
  state.posEma.clear();
  state.dbScore = null;
  state.dbScorer?.reset?.();
  autoSwitch.candId = null; autoSwitch.candSince = 0;
  autoSwitch.lastSwitch = performance.now();
  if (!byAuto) state.manualUntil = performance.now() + SWITCH_EVAL.manualGraceMs;
  renderRules(null); cuesEl.innerHTML = "";
  hideSuggest();
  updatePoseCard();
  voice.speak((byAuto ? "已自动切换到" : "已切换到") + p.name.split(" ")[0]);
}

/* ---------------- UI 初始化 ---------------- */
preloadPoseImages();
await snaps.ready();

POSES.forEach((p, i) => {
  const o = document.createElement("option");
  o.value = i; o.textContent = p.name;
  poseSelect.appendChild(o);
});

updatePoseCard();
applyVisibility();
renderGallery();

poseSelect.addEventListener("change", () => {
  switchPose(POSES[+poseSelect.value], false);
});

qualitySel.addEventListener("change", async () => {
  state.quality = qualitySel.value;
  const q = QUALITY[state.quality];
  state.frameInterval = 1000 / q.fps;
  toast("已切换画质：" + (state.quality === "accurate" ? "精细" : state.quality === "speed" ? "流畅" : "均衡"));
  if (state.running) await restartPipeline();
});

/* ---------------- 启动 ---------------- */
startBtn.addEventListener("click", async () => {
  startBtn.disabled = true;
  voice.unlock();
  try {
    await bootPipeline();
    splash.classList.add("hide");
    $("dot").classList.add("on");
    state.running = true;
    state.startedAt = performance.now();
    state.lastTick = performance.now();
    video.requestVideoFrameCallback(tick);
    voice.speak("开始练习");
  } catch (e) {
    console.error(e);
    splashHint.textContent = "启动失败：" + (e?.message || e);
    startBtn.disabled = false;
  }
});

async function bootPipeline() {
  if (!state.dbScorer) {
    state.dbScorer = createDbScorer({ intervalMs: 350 });
    loadStandards().catch(e => console.warn('[dbScore] 标准加载失败', e));
  }

  const q = QUALITY[state.quality];
  splashHint.textContent = "正在加载模型…";
  state.landmarker = await createPoseLandmarker({ quality: q.quality });

  splashHint.textContent = "正在打开摄像头…";
  state.stream = await openCamera({ facing: state.facing, width: q.width, height: q.height });
  video.srcObject = state.stream;
  await video.play();
  await new Promise((r) =>
    video.readyState >= 2 ? r() : video.addEventListener("loadeddata", r, { once: true }));

  overlay.resize(video.videoWidth, video.videoHeight);
}

async function restartPipeline() {
  const wasRunning = state.running;
  state.running = false;
  try {
    state.stream?.getTracks().forEach((t) => t.stop());
    state.smoother.reset(); state.ema.reset();
    state.shownLm = null; state.lmAt = 0;
    await bootPipeline();
  } catch (e) { toast("切换失败：" + e.message); }
  state.running = wasRunning;
  if (wasRunning) {
    state.lastTick = performance.now();
    video.requestVideoFrameCallback(tick);
  }
}

/* ---------------- 骨骼点（实时）+ 可选凸包轮廓 ---------------- */
const SKELETON = [
  [11,12],[11,13],[13,15],[12,14],[14,16],
  [11,23],[12,24],[23,24],[23,25],[25,27],[24,26],[26,28],
  [27,29],[29,31],[27,31],[28,30],[30,32],[28,32]
];
const JOINTS = [11,12,13,14,15,16,23,24,25,26,27,28];

function drawSkeletonStyled(ctx, lm, W, H, bad = [], mirror = false) {
  const X = (p) => (mirror ? W - p.x * W : p.x * W);
  const Y = (p) => p.y * H;
  ctx.save();
  ctx.lineWidth = Math.max(2, W / 360);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (lineStyle === "dashed") ctx.setLineDash([W / 80, W / 55]);

  for (const [a, b] of SKELETON) {
    const p1 = lm[a], p2 = lm[b];
    if (!p1 || !p2) continue;
    ctx.strokeStyle = (bad.includes(a) || bad.includes(b)) ? "#ff5d5d" : lineColor;
    ctx.beginPath();
    ctx.moveTo(X(p1), Y(p1));
    ctx.lineTo(X(p2), Y(p2));
    ctx.stroke();
  }
  ctx.setLineDash([]);
  for (const i of JOINTS) {
    const p = lm[i];
    if (!p) continue;
    ctx.beginPath();
    ctx.arc(X(p), Y(p), Math.max(3, W / 200), 0, Math.PI * 2);
    ctx.fillStyle = bad.includes(i) ? "#ff5d5d" : lineColor;
    ctx.fill();
  }
  ctx.restore();
}

function convexHull(pts) {
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const s = pts.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  const lower = [];
  for (const p of s) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = s.length - 1; i >= 0; i--) {
    const p = s[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

function getBBox(lm) {
  let minX = 1, minY = 1, maxX = 0, maxY = 0, n = 0;
  for (const i of HULL_PTS) {
    const p = lm[i]; if (!p) continue;
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
    n++;
  }
  if (!n) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/* 实时画面：只有骨骼点（+ 可选凸包轮廓），不画任何方框 */
function paintOverlay(ctx, lm, bad, W, H) {
  ctx.clearRect(0, 0, W, H);
  if (!lm || !W || !H) return;

  if (showContour) {
    const pts = HULL_PTS.map(i => lm[i]).filter(Boolean).map(p => ({ x: p.x, y: p.y }));
    const hull = convexHull(pts);
    if (hull.length >= 3) {
      ctx.save();
      ctx.strokeStyle = lineColor;
      ctx.lineWidth = Math.max(2, W / 300);
      if (lineStyle === "dashed") ctx.setLineDash([W / 80, W / 55]);
      ctx.beginPath();
      hull.forEach((p, i) => i ? ctx.lineTo(p.x * W, p.y * H) : ctx.moveTo(p.x * W, p.y * H));
      ctx.closePath();
      ctx.stroke();
      ctx.restore();
    }
  }

  if (showSkeleton) drawSkeletonStyled(ctx, lm, W, H, bad);
}

/* ---------------- 人形轮廓：用用户自己的 landmark 现画（不依赖参考图片） ---------------- */
function hexToRgb(hex) {
  let h = String(hex).replace("#", "");
  if (h.length === 3) h = h.split("").map(c => c + c).join("");
  const n = parseInt(h, 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function drawBodyOutlineOn(ctx, lm, W, H, color) {
  const bb = getBBox(lm);
  if (!bb) return;

  const pad = 0.08;
  const x0 = Math.max(0, Math.floor((bb.x - bb.w * pad) * W));
  const y0 = Math.max(0, Math.floor((bb.y - bb.h * pad) * H));
  const x1 = Math.min(W, Math.ceil((bb.x + bb.w * (1 + pad)) * W));
  const y1 = Math.min(H, Math.ceil((bb.y + bb.h * (1 + pad)) * H));
  const cw = x1 - x0, ch = y1 - y0;
  if (cw < 10 || ch < 10) return;

  const P = (i) => lm[i] ? { x: lm[i].x * W - x0, y: lm[i].y * H - y0 } : null;

  const sil = document.createElement("canvas");
  sil.width = cw; sil.height = ch;
  const g = sil.getContext("2d", { willReadFrequently: true });
  g.fillStyle = "#fff"; g.strokeStyle = "#fff";
  g.lineCap = "round"; g.lineJoin = "round";

  const bodyH = Math.max(1, bb.h * H);
  const armW = Math.max(6, bodyH * 0.045);
  const legW = Math.max(8, bodyH * 0.075);

  const s1 = P(11), s2 = P(12), h1 = P(23), h2 = P(24);

  if (s1 && s2 && h1 && h2) {
    g.beginPath();
    g.moveTo(s1.x, s1.y); g.lineTo(s2.x, s2.y);
    g.lineTo(h2.x, h2.y); g.lineTo(h1.x, h1.y);
    g.closePath(); g.fill();
  }

  g.lineWidth = armW;
  for (const [a, b, c] of [[11, 13, 15], [12, 14, 16]]) {
    const pa = P(a), pb = P(b), pc = P(c);
    if (!pa || !pb || !pc) continue;
    g.beginPath(); g.moveTo(pa.x, pa.y); g.lineTo(pb.x, pb.y); g.lineTo(pc.x, pc.y); g.stroke();
  }

  g.lineWidth = legW;
  for (const [a, b, c] of [[23, 25, 27], [24, 26, 28]]) {
    const pa = P(a), pb = P(b), pc = P(c);
    if (!pa || !pb || !pc) continue;
    g.beginPath(); g.moveTo(pa.x, pa.y); g.lineTo(pb.x, pb.y); g.lineTo(pc.x, pc.y); g.stroke();
  }
  for (const [a, b] of [[27, 31], [28, 32]]) {
    const pa = P(a), pb = P(b);
    if (!pa || !pb) continue;
    g.beginPath(); g.moveTo(pa.x, pa.y); g.lineTo(pb.x, pb.y); g.stroke();
  }

  const e1 = P(7), e2 = P(8);
  if (e1 && e2) {
    const cx = (e1.x + e2.x) / 2, cy = (e1.y + e2.y) / 2;
    const r = Math.max(Math.hypot(e1.x - e2.x, e1.y - e2.y) * 0.72, bodyH * 0.07);
    g.beginPath();
    g.ellipse(cx, cy - r * 0.2, r * 0.82, r, 0, 0, Math.PI * 2);
    g.fill();
    if (s1 && s2) {
      g.lineWidth = Math.max(6, bodyH * 0.05);
      g.beginPath();
      g.moveTo((s1.x + s2.x) / 2, (s1.y + s2.y) / 2);
      g.lineTo(cx, cy);
      g.stroke();
    }
  }

  const d = g.getImageData(0, 0, cw, ch).data;
  const mask = new Uint8Array(cw * ch);
  for (let i = 0; i < cw * ch; i++) mask[i] = d[i * 4 + 3] > 40 ? 1 : 0;

  const [r, gg, b] = hexToRgb(color);
  const out = document.createElement("canvas");
  out.width = cw; out.height = ch;
  const og = out.getContext("2d");
  const idata = og.createImageData(cw, ch);
  const od = idata.data;
  const R = Math.max(2, Math.round(cw / 140));

  for (let y = 1; y < ch - 1; y++) {
    for (let x = 1; x < cw - 1; x++) {
      const i = y * cw + x;
      if (!mask[i]) continue;
      if (mask[i - 1] && mask[i + 1] && mask[i - cw] && mask[i + cw]) continue;
      for (let dy = -R; dy <= R; dy++) {
        for (let dx = -R; dx <= R; dx++) {
          if (dx * dx + dy * dy > R * R) continue;
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
          const p = (ny * cw + nx) * 4;
          od[p] = r; od[p + 1] = gg; od[p + 2] = b; od[p + 3] = 255;
        }
      }
    }
  }
  og.putImageData(idata, 0, 0);

  ctx.save();
  ctx.globalAlpha = 0.9;
  ctx.drawImage(out, x0, y0);
  ctx.restore();
}

/* ---------------- 主循环 ---------------- */
let fpsCount = 0, fpsAt = performance.now();
let autoSnap = false;
let lastAutoAt = 0;

function tick() {
  if (!state.running) return;
  video.requestVideoFrameCallback(tick);

  const now = performance.now();
  const dt = now - state.lastTick;
  state.lastTick = now;

  if (now - state.lastDetectAt < state.frameInterval) return;
  state.lastDetectAt = now;
  if (video.readyState < 2 || video.currentTime === state.lastVideoTime) return;
  state.lastVideoTime = video.currentTime;

  let res;
  try { res = state.landmarker.detectForVideo(video, now); }
  catch (e) { console.warn(e); return; }

  const raw = res?.landmarks?.[0];
  if (!raw) { onNoPose(); return; }

  const lm = adaptiveSmooth(repairLandmarks(raw, 0.35), now);
  state.bodyFacing = detectFacing(lm);

  const { strict } = QUALITY[state.quality];
  const out = evaluate(state.pose, lm, { strict });
  // ===== 数据库评分（dbScore.js）=====
  const dbEval = state.dbScorer ? state.dbScorer.update(state.pose, lm, now) : null;
  if (dbEval && dbEval !== state.dbScore) { state.dbScore = dbEval; renderRules(); }
  const cov = coverageCheck(lm);
  state.bodyCoverage = cov;
  if (dbEval) {
    if (!cov.ok) {
      dbEval.rawScore = dbEval.score;
      dbEval.score = Math.min(dbEval.score, 59);
      dbEval.grade = 'E';
      dbEval.gradeLabel = '全身未入镜';
      dbEval.missingParts = cov.missing;
    }
    // 后端 /score/evaluate 的 score 是 0-100 制，本地评分链路统一是 0-1 制（UI/EMA/保持时长/定格都 ×100 显示）
    const pct = Number(dbEval.score);
    out.score = Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : 0;
  }
  const score = state.ema.push(out.score);

  if (score >= 0.78) state.hold += dt; else state.hold = 0;
  state.last = { lm, out, score, dbScore: state.dbScore };

  if (video.videoWidth && (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight)) {
    overlay.resize(video.videoWidth, video.videoHeight);
  }

  paintOverlay(overlayCtx, lm, out.badJoints, canvas.width, canvas.height);

  updateUI(score, out);
  pushScore(score);

  if (autoSnap && score >= 0.90 && state.hold >= 2000 && now - lastAutoAt > 15000) {
    lastAutoAt = now;
    takeSnapshot(true);
  }

  if (state.voiceOn && now - state.lastVoiceAt > 4000) {
    if (out.cues.length) { voice.coach(out.cues, score); state.lastVoiceAt = now; }
    else if (score >= 0.93) { voice.speak("很好"); state.lastVoiceAt = now; }
  }

  if (now >= autoSwitch.nextAt) {
    autoSwitch.nextAt = now + AUTO_SWITCH.everyMs;
    try { evaluateAutoSwitch(now, lm); }
    catch (err) {
      console.error("[自动切换] 出错:", err);
      showSwitchStatus("出错：" + (err?.message || err));
    }
  }

  if (cast.connected) {
    cast.send({
      score, hold: state.hold, pose: state.pose.name, cues: out.cues,
      lm: lm.map((p) => [+p.x.toFixed(4), +p.y.toFixed(4), +(p.visibility ?? 1).toFixed(2)])
    });
  }

  fpsCount++;
  if (now - fpsAt > 1000) {
    fpsEl.textContent = fpsCount + " fps";
    fpsCount = 0; fpsAt = now;
  }
}

function onNoPose() {
  overlayCtx.clearRect(0, 0, canvas.width, canvas.height);
  state.ema.reset(); state.hold = 0; state.last = null;
  state.shownLm = null; state.lmAt = 0;
  scoreEl.textContent = "0";
  gradeEl.textContent = "--";
  cuesEl.innerHTML = `<div class="cue">请后退一步，让全身进入画面</div>`;
  holdEl.textContent = "保持 0.0s";
  if (recogBadge) recogBadge.hidden = true;
  renderRules(null);
}

function pushScore(s) {
  state.scores.push(s);
  if (state.scores.length > 3000) state.scores.shift();
}

/* ---------------- UI ---------------- */
function updateUI(score, out) {
  const s = Math.round(score * 100);
  scoreEl.textContent = s;
  const g = gradeOf(s);
  gradeEl.textContent = `${g.grade} · ${g.label}`;
  gradeEl.style.color = g.color;
  scoreEl.style.color = g.color;

  holdEl.textContent = `保持 ${(state.hold / 1000).toFixed(1)}s`;
  cuesEl.innerHTML = (out.cues || []).slice(0, 3)
    .map((x) => `<div class="cue">${x}</div>`).join("");

  renderRules(out);
  renderStats();
}

function renderRules() {
  const box = document.getElementById('ruleList');
  if (!box) return;
  const cov = state.bodyCoverage;
  if (cov && !cov.ok) {
    box.innerHTML = `<div class="rule">全身未入镜（可见 ${Math.round((cov.ratio ?? 0) * 100)}%），缺少：${(cov.missing || []).join("、") || "下半身"}<br>请后退到 1.5~2.5 米，或调低摄像头高度，让头顶到脚都在画面里。</div>`;
    return;
  }
  const e = state.dbScore;
  if (!e || e.poseId !== dbIdOf(state.pose)) {
    box.innerHTML = '<div class="rule">数据库评分标准加载中…</div>';
    return;
  }
  if (!e.results.length) {
    box.innerHTML = '<div class="rule">该体式暂无 DB 评分标准</div>';
    return;
  }
  box.innerHTML = e.results.map(r => {
    const ok = !r.missing && (r.deduct ?? 0) <= 0.05;
    const val = r.value == null ? '—' : Math.round(r.value) + '°';
    const loss = ok ? '✓' : '−' + Number(r.deduct ?? 0).toFixed(1) + ' 分';
    return `<div class="rule ${ok ? 'ok' : 'bad'}">
      <span class="joint">${r.joint}</span>
      <span class="range">${r.min}–${r.max}°</span>
      <span class="value">${val}</span>
      <span class="loss">${loss}</span>
      ${ok ? '' : `<span class="why">${reasonText(r)}</span>`}
    </div>`;
  }).join('');
}

function renderStats() {
  if (!state.scores.length) { statLine.textContent = "—"; return; }
  const avg = state.scores.reduce((a, b) => a + b, 0) / state.scores.length;
  const max = Math.max(...state.scores);
  const min = Math.min(...state.scores);
  const dur = Math.round((performance.now() - state.startedAt) / 1000);
  statLine.textContent =
    `平均 ${Math.round(avg * 100)} · 最高 ${Math.round(max * 100)} · 最低 ${Math.round(min * 100)} · 时长 ${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, "0")}`;
}

function showSuggest(pose, score) {
  state.suggest = pose;
  suggestEl.hidden = false;
  suggestEl.textContent = `看起来你在做「${pose.name}」（${Math.round(score * 100)} 分）—— 点这里切换`;
}
function hideSuggest() { state.suggest = null; suggestEl.hidden = true; if (recogBadge) recogBadge.hidden = true; }

suggestEl.addEventListener("click", () => {
  if (!state.suggest) return;
  switchPose(state.suggest, false);
});

/* ---------------- 定格：人形轮廓 + 骨骼点叠在用户截图上 ---------------- */
$("snapBtn").addEventListener("click", () => takeSnapshot(false));

$("autoSnapBtn").addEventListener("click", (e) => {
  autoSnap = !autoSnap;
  e.currentTarget.classList.toggle("on", autoSnap);
  toast(autoSnap ? "自动定格已开启：动作标准保持 2 秒自动拍照" : "自动定格已关闭");
});

function takeSnapshot(isAuto) {
  const s = state.last;
  if (!s?.lm) { if (!isAuto) toast("还没检测到人体，先站进画面"); return; }
  if (!video.videoWidth) { if (!isAuto) toast("视频还没就绪"); return; }

  const W = video.videoWidth, H = video.videoHeight;
  const curDbId = dbIdOf(state.pose);
  const rawEval = s.dbScore || state.dbScore;
  // 只用在当前体式上算出来的评分结果，避免切换体式瞬间拿旧体式的角度标上去
  const dbEval = (rawEval && rawEval.poseId === curDbId) ? rawEval : null;

  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");

  // 1) 摄像头画面（镜像，与屏幕显示一致）
  g.save();
  g.translate(W, 0); g.scale(-1, 1);
  g.drawImage(video, 0, 0, W, H);
  g.restore();

  // 2) 用户骨骼点（定格图是镜像的，必须 mirror=true，和画面里的身体重合）
  drawSkeletonStyled(g, s.lm, W, H, s.out.badJoints, true);

  // 3) 关键点角度分析标注（自动避让；内部已按镜像换算屏幕坐标）
  drawAngleAnalysis(g, s.lm, W, H, dbEval);

  const pad = Math.round(W * 0.03);
  g.font = `600 ${Math.round(W / 22)}px -apple-system,"PingFang SC",sans-serif`;
  g.textBaseline = "top";
  g.fillStyle = "rgba(0,0,0,.45)";
  g.fillRect(pad, pad, W * 0.46, H * 0.16);
  g.fillStyle = "#3ddc97";
  g.fillText(`${Math.round(s.score * 100)} 分`, pad * 1.6, pad * 1.4);
  g.fillStyle = "#e9eef5";
  g.font = `400 ${Math.round(W / 40)}px -apple-system,"PingFang SC",sans-serif`;
  const gg = gradeOf(Math.round(s.score * 100));
  g.fillText(`${state.pose.name} · ${gg.grade}`, pad * 1.6, pad * 1.4 + W / 22 + 8);

  const maxSide = 1080;
  const scale = Math.min(1, maxSide / Math.max(W, H));
  const fc = document.createElement("canvas");
  fc.width = Math.round(W * scale);
  fc.height = Math.round(H * scale);
  fc.getContext("2d").drawImage(c, 0, 0, fc.width, fc.height);
  const full = fc.toDataURL("image/jpeg", 0.85);

  const t = document.createElement("canvas");
  const tw = 360, th = Math.round((tw * H) / W);
  t.width = tw; t.height = th;
  t.getContext("2d").drawImage(c, 0, 0, tw, th);
  const thumb = t.toDataURL("image/jpeg", 0.72);

  const wsum = (s.out.results || []).reduce((a, r) => a + (r.rule.weight ?? 1) * (r.missing ? 0.5 : 1), 0);
  const deductions = dbEval ? deductionsOf(dbEval) : [];

  const shape = bodyShape(s.lm);

  const item = snaps.add({
    thumb, full,
    pose: state.pose.name,
    poseId: state.pose.id,
    score: s.score,
    cues: s.out.cues || [],
    deductions,
    shape,
    auto: !!isAuto
  });
  fullCache.set(item.id, full);

  toast((isAuto ? "自动定格 " : "已定格 ") + Math.round(s.score * 100) + " 分");
  voice.speak("已定格，" + Math.round(s.score * 100) + " 分", { force: true });
  renderGallery();

  submitPractice({
    poseId: state.pose.dbId ?? null,
    poseName: state.pose.name,
    score: s.score,
    cues: s.out.cues,
    duration: (performance.now() - state.startedAt) / 1000
  }).catch(() => {});
}

/* ---------------- 记录抽屉 ---------------- */
function renderGallery() {
  const items = snaps.all;
  if (!items.length) {
    galleryList.innerHTML = `<div class="empty">还没有定格。<br>练习时点「📸 定格」或「🤖 自动」，会保存截图、分数和扣分明细。</div>`;
    return;
  }

  galleryList.innerHTML = items.map((it) => {
    const s = Math.round(it.score * 100);
    const g = gradeOf(s);
    return `<figure class="snap" data-open="${it.id}">
      <img src="${it.thumb}" alt="">
      <figcaption>
        <b style="color:${g.color}">${s} 分 · ${g.grade} ${g.label}</b>
        <span>${it.pose}${it.auto ? " · 自动" : ""}</span>
        <time>${new Date(it.ts).toLocaleString("zh-CN", { hour12: false })}</time>
      </figcaption>
    </figure>`;
  }).join("");
}

/* ---------------- 大图查看器 ---------------- */
const viewer = $("viewer");
let viewingId = null;

function openViewer(id) {
  const it = snaps.get(id);
  if (!it) return;
  viewingId = id;

  const sc = Math.round(it.score * 100);
  const g = gradeOf(sc);

  $("vImg").src = it.full || it.thumb;
  vzReset();
  $("vScore").textContent = `${sc} 分 · ${g.grade} ${g.label}`;
  $("vScore").style.color = g.color;
  $("vPose").textContent = it.pose + (it.auto ? " · 自动定格" : "");
  $("vTime").textContent = new Date(it.ts).toLocaleString("zh-CN", { hour12: false });

  const cues = (it.cues || []).filter(Boolean);
  const ded = (it.deductions || []).filter(d => d.loss > 0.05);

  let html = "";
  if (ded.length) {
    html += ded.map(d =>
      `<li>${d.label}：<b style="color:#ff5d5d">-${d.loss.toFixed(1)} 分</b>${d.missing ? "（未识别）" : ""}</li>`
    ).join("");
  }
  if (cues.length) html += cues.map(c => `<li>${c}</li>`).join("");
  if (it.shape) {
    html += `<li>体型：肩宽比 ${it.shape.shoulderRatio} · 腿长比 ${it.shape.legRatio} · 躯干比 ${it.shape.torsoRatio}</li>`;
  }

  $("vCues").innerHTML = html || `<li style="color:var(--ok);list-style:none;margin-left:-16px">姿势标准，没有扣分</li>`;

  viewer.hidden = false;
}

function closeViewer() { viewer.hidden = true; viewingId = null; vzReset(); }
$("vClose").addEventListener("click", closeViewer);

/* ---------- 查看器详情：可隐藏 + 位置可选（底/顶/左/右） ---------- */
const VIEWER_INFO_KEY = "viewerInfoHidden";
const VIEWER_POS_KEY = "viewerInfoPos";
const vInfo = viewer.querySelector(".viewer-info");
const vInfoBtn = $("vInfoBtn");
const vPosSel = $("vInfoPos");
let vInfoHidden = localStorage.getItem(VIEWER_INFO_KEY) === "1";
let vInfoPos = localStorage.getItem(VIEWER_POS_KEY) || "bottom";
if (!["bottom", "top", "left", "right"].includes(vInfoPos)) vInfoPos = "bottom";

function applyViewerLayout() {
  viewer.classList.toggle("info-hidden", vInfoHidden);
  viewer.classList.toggle("pos-top", vInfoPos === "top");
  viewer.classList.toggle("pos-left", vInfoPos === "left");
  viewer.classList.toggle("pos-right", vInfoPos === "right");
  vInfo.hidden = vInfoHidden;
  vInfoBtn.textContent = vInfoHidden ? "显示详情 ▴" : "隐藏详情 ▾";
  if (vPosSel) { vPosSel.value = vInfoPos; vPosSel.disabled = vInfoHidden; }
}
vInfoBtn.addEventListener("click", () => {
  vInfoHidden = !vInfoHidden;
  localStorage.setItem(VIEWER_INFO_KEY, vInfoHidden ? "1" : "0");
  applyViewerLayout();
  requestAnimationFrame(() => { if (!viewer.hidden) { vzClamp(); vzApply(); } });
});
vPosSel && vPosSel.addEventListener("change", () => {
  vInfoPos = vPosSel.value;
  localStorage.setItem(VIEWER_POS_KEY, vInfoPos);
  applyViewerLayout();
  requestAnimationFrame(() => { if (!viewer.hidden) { vzClamp(); vzApply(); } });
});
applyViewerLayout();

/* ---------- 查看器图片：任意位置滚轮/双指缩放 + 拖动平移 + 双击放大 ---------- */
const vWrap = $("vImg").parentElement;
const vz = { s: 1, x: 0, y: 0, ptrs: new Map(), pinch: null };
const VZ_MIN = 1, VZ_MAX = 8;

function vzApply() {
  $("vImg").style.transform = `translate(${vz.x}px, ${vz.y}px) scale(${vz.s})`;
}
/* 图片按 contain 适配后的实际显示尺寸（未缩放时） */
function vzFitted() {
  const img = $("vImg");
  const vw = vWrap.clientWidth, vh = vWrap.clientHeight;
  const nw = img.naturalWidth || vw || 1, nh = img.naturalHeight || vh || 1;
  const k = Math.min(vw / nw, vh / nh) || 1;
  return { w: nw * k, h: nh * k, vw, vh };
}
function vzClamp() {
  vz.s = Math.max(VZ_MIN, Math.min(VZ_MAX, vz.s));
  const f = vzFitted();
  const mx = Math.max(0, (f.w * vz.s - f.vw) / 2);
  const my = Math.max(0, (f.h * vz.s - f.vh) / 2);
  vz.x = Math.max(-mx, Math.min(mx, vz.x));
  vz.y = Math.max(-my, Math.min(my, vz.y));
}
function vzReset() { vz.s = 1; vz.x = 0; vz.y = 0; vz.ptrs.clear(); vz.pinch = null; vzApply(); }
/* px,py：相对视口（图片区）中心的坐标；以该点为中心缩放 */
function vzZoomAt(px, py, factor) {
  const ns = Math.max(VZ_MIN, Math.min(VZ_MAX, vz.s * factor));
  const k = ns / vz.s;
  vz.x = px - (px - vz.x) * k;
  vz.y = py - (py - vz.y) * k;
  vz.s = ns;
  vzClamp();
  if (vz.s <= 1.0001) { vz.x = 0; vz.y = 0; }
  vzApply();
}
function vzRel(clientX, clientY) {
  const r = vWrap.getBoundingClientRect();
  return { x: clientX - (r.left + r.width / 2), y: clientY - (r.top + r.height / 2) };
}

/* 鼠标滚轮：以指针所在位置为中心缩放 */
vWrap.addEventListener("wheel", (e) => {
  if (viewer.hidden) return;
  e.preventDefault();
  const p = vzRel(e.clientX, e.clientY);
  const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
  vzZoomAt(p.x, p.y, Math.exp(-dy * 0.0018));
}, { passive: false });

/* 指针：单指/鼠标拖动平移，双指捧合缩放 */
vWrap.addEventListener("pointerdown", (e) => {
  if (viewer.hidden) return;
  if (e.target.closest("button")) return;
  try { vWrap.setPointerCapture(e.pointerId); } catch {}
  vz.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (vz.ptrs.size === 2) {
    const [a, b] = [...vz.ptrs.values()];
    vz.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  }
});
vWrap.addEventListener("pointermove", (e) => {
  if (!vz.ptrs.has(e.pointerId)) return;
  const prev = vz.ptrs.get(e.pointerId);
  vz.ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (vz.ptrs.size === 1) {
    if (vz.s > 1) {
      vz.x += e.clientX - prev.x;
      vz.y += e.clientY - prev.y;
      vzClamp();
      vzApply();
    }
  } else if (vz.ptrs.size === 2 && vz.pinch) {
    const [a, b] = [...vz.ptrs.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    // 先跟手中点平移，再以中点为铀缩放
    vz.x += mx - vz.pinch.mx;
    vz.y += my - vz.pinch.my;
    const p = vzRel(mx, my);
    vzZoomAt(p.x, p.y, d / vz.pinch.d);
    vz.pinch = { d, mx, my };
  }
});
function vzPointerEnd(e) {
  vz.ptrs.delete(e.pointerId);
  if (vz.ptrs.size < 2) vz.pinch = null;
}
vWrap.addEventListener("pointerup", vzPointerEnd);
vWrap.addEventListener("pointercancel", vzPointerEnd);

/* 双击/双击屏：在点击位置放大，再双击恢复 */
vWrap.addEventListener("dblclick", (e) => {
  if (viewer.hidden || e.target.closest("button")) return;
  if (vz.s > 1.05) { vzReset(); return; }
  const p = vzRel(e.clientX, e.clientY);
  vzZoomAt(p.x, p.y, 2.4);
});
window.addEventListener("resize", () => { if (!viewer.hidden) { vzClamp(); vzApply(); } });

$("vSave").addEventListener("click", () => {
  const it = snaps.get(viewingId);
  if (!it) return;
  const a = document.createElement("a");
  a.href = it.full || it.thumb;
  a.download = `yoga-${it.pose}-${Math.round(it.score * 100)}-${it.id}.jpg`;
  a.click();
});

$("vDel").addEventListener("click", () => {
  if (!viewingId) return;
  if (!confirm("删除这条记录？")) return;
  snaps.remove(viewingId);
  fullCache.delete(viewingId);
  closeViewer();
  renderGallery();
  toast("已删除");
});

galleryList.addEventListener("click", (e) => {
  const card = e.target.closest("[data-open]");
  if (card) openViewer(card.dataset.open);
});

$("galleryBtn").addEventListener("click", () => { renderGallery(); gallery.hidden = false; });
$("galleryClose").addEventListener("click", () => { gallery.hidden = true; });
$("galleryClear").addEventListener("click", () => {
  if (!snaps.all.length) return;
  if (confirm("清空全部定格记录？")) { snaps.clear(); fullCache.clear(); renderGallery(); }
});

/* ---------------- 语音开关 ---------------- */
$("voiceBtn").addEventListener("click", (e) => {
  state.voiceOn = !state.voiceOn;
  voice.setEnabled(state.voiceOn);
  e.target.classList.toggle("on", state.voiceOn);
  e.target.textContent = state.voiceOn ? "🔊 语音" : "🔇 静音";
  toast(state.voiceOn ? "语音已开启" : "语音已关闭");
});

/* ---------------- 投屏 ---------------- */
$("castBtn").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  if (cast.connected) { cast.stop(); btn.classList.remove("on"); toast("已断开投屏"); return; }
  try {
    await cast.startPresentation();
    btn.classList.add("on"); toast("已投屏到第二屏");
    return;
  } catch {}

  const proto = location.protocol === "https:" ? "wss" : "ws";
  try {
    await cast.startWebSocket(`${proto}://${location.host}/ws`);
    btn.classList.add("on");
    toast("投屏通道已开，另一台设备打开 /cast.html");
  } catch {
    cast.startBroadcast();
    btn.classList.add("on");
    toast("同机投屏：新窗口打开 /cast.html");
  }
});

/* ---------------- 蓝牙 ---------------- */
$("bleBtn").addEventListener("click", async (e) => {
  const btn = e.currentTarget;
  if (!bleSupported()) { toast("此浏览器不支持蓝牙，请用安卓 Chrome"); return; }
  try {
    await connectHeartRate((bpm) => { hrBox.hidden = false; hrEl.textContent = bpm ?? "--"; });
    btn.classList.add("on");
    toast("心率带已连接");
  } catch (err) { toast("蓝牙失败：" + (err?.message || err)); }
});

/* ---------------- 镜头切换 ---------------- */
$("flipBtn").addEventListener("click", async () => {
  state.facing = state.facing === "user" ? "environment" : "user";
  if (!state.stream) return;
  await restartPipeline();
});

/* ---------------- 提示条 ---------------- */
let toastTimer;
function toast(msg, ms = 2600) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), ms);
}

/* ---------------- PWA ---------------- */
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
