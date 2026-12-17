from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
import pymysql
import math
import json
import time
import os
from typing import Optional, List

app = FastAPI(title="瑜伽姿态评估后端接口", version="2.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"], allow_credentials=True,
    allow_methods=["*"], allow_headers=["*"],
)

DB_CONFIG = {
    "host": "127.0.0.1", "port": 3306,
    "user": "root", "password": "123456",
    "charset": "utf8mb4",
}


def get_conn(db_name: str):
    return pymysql.connect(database=db_name, **DB_CONFIG)


# ==================== 一、OpenPose BODY_18 关键点角度计算 ====================
NOSE, NECK = 0, 1
RSH, REL, RW = 2, 3, 4
LSH, LEL, LW = 5, 6, 7
RHIP, RK, RA = 8, 9, 10
LHIP, LK, LA = 11, 12, 13


def _angle3(a, b, c):
    v1x, v1y = a[0] - b[0], a[1] - b[1]
    v2x, v2y = c[0] - b[0], c[1] - b[1]
    n1 = math.hypot(v1x, v1y)
    n2 = math.hypot(v2x, v2y)
    if n1 < 1e-6 or n2 < 1e-6:
        return None
    cos_v = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (n1 * n2)))
    return math.degrees(math.acos(cos_v))


def _mid(p, q):
    return ((p[0] + q[0]) / 2.0, (p[1] + q[1]) / 2.0)


def _mean(vals):
    vals = [v for v in vals if v is not None]
    return sum(vals) / len(vals) if vals else None


def _knee(kp, side):
    if side == "L":
        return _angle3(kp[LHIP], kp[LK], kp[LA])
    return _angle3(kp[RHIP], kp[RK], kp[RA])


def _hip_angle(kp, side):
    if side == "L":
        return _angle3(kp[LSH], kp[LHIP], kp[LK])
    return _angle3(kp[RSH], kp[RHIP], kp[RK])


def _shoulder_angle(kp, side):
    if side == "L":
        return _angle3(kp[LEL], kp[LSH], kp[LHIP])
    return _angle3(kp[REL], kp[RSH], kp[RHIP])


def _spine_angle(kp):
    """躯干（颈→髋中点）与竖直向上方向的夹角"""
    n = kp[NECK]
    hm = _mid(kp[LHIP], kp[RHIP])
    vx, vy = hm[0] - n[0], hm[1] - n[1]
    ln = math.hypot(vx, vy)
    if ln < 1e-6:
        return None
    return math.degrees(math.acos(max(-1.0, min(1.0, -vy / ln))))


def _infer_front(kp):
    kl, kr = _knee(kp, "L"), _knee(kp, "R")
    if kl is None: return "R"
    if kr is None: return "L"
    return "L" if kl < kr else "R"


def _support_side(kp):
    kl, kr = _knee(kp, "L"), _knee(kp, "R")
    if kl is None: return "R"
    if kr is None: return "L"
    return "L" if kl >= kr else "R"


def measure_joint(name, kp, front_leg=None):
    """把 pose_angle_standard.joint_name 翻译成三个关键点的角度测量"""
    j = (name or "").replace(" ", "")
    front = front_leg if front_leg in ("L", "R") else _infer_front(kp)
    back = "R" if front == "L" else "L"
    support = _support_side(kp)
    lifted = "R" if support == "L" else "L"

    # 屈曲类：180 - 内角
    if "屈曲" in j:
        if "膝" in j:
            m = _mean([_knee(kp, "L"), _knee(kp, "R")])
            return None if m is None else 180.0 - m
        if "髋" in j:
            m = _mean([_hip_angle(kp, "L"), _hip_angle(kp, "R")])
            return None if m is None else 180.0 - m

    if "上顶" in j:   # 髋关节上顶角度 = 肩中点-髋中点-膝中点
        sm = _mid(kp[LSH], kp[RSH])
        hm = _mid(kp[LHIP], kp[RHIP])
        km = _mid(kp[LK], kp[RK])
        return _angle3(sm, hm, km)

    if "双臂" in j:   # 双臂上举夹角 / 双臂水平夹角
        return _angle3(kp[LW], kp[NECK], kp[RW])

    if "脊柱" in j:
        return _spine_angle(kp)

    if j == "肩关节":
        return _mean([_shoulder_angle(kp, "L"), _shoulder_angle(kp, "R")])

    if "膝" in j:
        if "前腿" in j: return _knee(kp, front)
        if "后腿" in j: return _knee(kp, back)
        if "支撑腿" in j: return _knee(kp, support)
        if "抬起腿" in j: return _knee(kp, lifted)
        return _mean([_knee(kp, "L"), _knee(kp, "R")])

    if "髋" in j:
        if "前腿" in j: return _hip_angle(kp, front)
        if "后腿" in j: return _hip_angle(kp, back)
        if "抬起腿" in j: return _hip_angle(kp, lifted)
        return _mean([_hip_angle(kp, "L"), _hip_angle(kp, "R")])

    return None


# ==================== 二、评分（完全按数据库区间） ====================
GRADE_TABLE = [(90, "A", "优秀"), (80, "B", "良好"), (70, "C", "合格"),
               (60, "D", "待改进"), (0, "E", "不合格")]
DEDUCT_FULL_DEGREE = 20.0  # 超出数据库区间多少度，该项扣满


def grade_of(score: float):
    for lo, g, gn in GRADE_TABLE:
        if score >= lo:
            return g, gn
    return "E", "不合格"


def _fetch_rules(pose_id: int):
    conn = get_conn("yoga_standard_db")
    cur = conn.cursor(pymysql.cursors.DictCursor)
    cur.execute("SHOW COLUMNS FROM pose_angle_standard LIKE 'weight'")
    has_w = cur.fetchone() is not None
    wcol = "weight" if has_w else "1 AS weight"
    cur.execute(
        f"SELECT id, pose_id, joint_name, min_angle, max_angle, {wcol} "
        f"FROM pose_angle_standard WHERE pose_id=%s ORDER BY id", (pose_id,)
    )
    rows = cur.fetchall()
    cur.close(); conn.close()
    return rows


HINTS = {
    "肩关节": "手臂与躯干未成一条直线，注意手臂伸展方向",
    "膝关节": "膝盖的伸直/屈曲程度不符合标准",
    "髋关节": "髋部角度有偏差，注意骨盆位置",
    "双臂上举夹角": "双臂没有上举到位，注意双手向上伸展",
    "双臂水平夹角": "双臂未成一条直线，注意向两侧伸展",
    "脊柱直立角度": "脊柱未保持直立，注意向上延展",
    "脊柱前屈角度": "前屈幅度不足，腹部尽量靠近大腿",
    "膝关节屈曲": "膝盖屈曲角度不符合要求",
    "髋关节屈曲": "髋关节屈曲角度不符合要求",
    "髋关节上顶角度": "髋部上顶高度不足，注意臀腿发力",
}


def _hint(joint):
    for k, v in HINTS.items():
        if k in joint:
            return v
    return ""


def evaluate_pose(pose_id: int, kp: List[List[float]], front_leg: Optional[str] = None):
    conn = get_conn("yoga_standard_db")
    cur = conn.cursor(pymysql.cursors.DictCursor)
    cur.execute("SELECT pose_name FROM standard_pose WHERE pose_id=%s", (pose_id,))
    p = cur.fetchone()
    cur.close(); conn.close()
    if not p:
        raise HTTPException(status_code=404, detail="体式不存在")

    rules = _fetch_rules(pose_id)
    if not rules:
        raise HTTPException(status_code=404, detail="该体式没有评分标准")

    tw = sum(float(r["weight"]) for r in rules) or 1.0
    items = []

    for r in rules:
        w = float(r["weight"])
        full = round(100.0 * w / tw, 1)
        lo, hi = float(r["min_angle"]), float(r["max_angle"])
        theta = measure_joint(r["joint_name"], kp, front_leg)

        if theta is None:
            items.append({
                "joint_name": r["joint_name"], "measured": None,
                "min_angle": lo, "max_angle": hi, "deviation": None,
                "deduct": full, "full_score": full,
                "reason": f"{r['joint_name']}关键点缺失，无法判定，扣 {full:.0f} 分"
            })
            continue

        theta = round(theta, 1)
        if lo <= theta <= hi:
            dev = 0.0
            deduct = 0.0
            reason = "角度在标准区间内"
        else:
            dev = (lo - theta) if theta < lo else (theta - hi)
            deduct = round(full * min(dev / DEDUCT_FULL_DEGREE, 1.0), 1)
            side = "低于下限" if theta < lo else "超出上限"
            reason = (f"{r['joint_name']} {theta:.0f}°，标准 {lo:.0f}–{hi:.0f}°，"
                      f"{side} {dev:.0f}°，扣 {deduct:.0f} 分。{_hint(r['joint_name'])}")

        items.append({
            "joint_name": r["joint_name"], "measured": theta,
            "min_angle": lo, "max_angle": hi, "deviation": round(dev, 1),
            "deduct": deduct, "full_score": full, "reason": reason
        })

    score = round(max(0.0, 100.0 - sum(i["deduct"] for i in items)), 1)
    g, gn = grade_of(score)
    feedback = "；".join(i["reason"] for i in items if i["deduct"] > 0) or "动作标准，继续保持"
    return {"pose_id": pose_id, "pose_name": p["pose_name"], "score": score,
            "grade": g, "grade_name": gn, "items": items, "feedback": feedback}


# ==================== 三、体式自动识别（可调灵敏度） ====================
_RULES_CACHE = {"t": 0.0, "data": None}


def _all_rules_grouped():
    if _RULES_CACHE["data"] and time.time() - _RULES_CACHE["t"] < 3:
        return _RULES_CACHE["data"]
    conn = get_conn("yoga_standard_db")
    cur = conn.cursor(pymysql.cursors.DictCursor)
    cur.execute("""
        SELECT p.pose_id, p.pose_name, r.joint_name, r.min_angle, r.max_angle
        FROM pose_angle_standard r
        JOIN standard_pose p ON p.pose_id = r.pose_id
        ORDER BY p.pose_id, r.id
    """)
    groups = {}
    for r in cur.fetchall():
        g = groups.setdefault(r["pose_id"], {"pose_name": r["pose_name"], "rules": []})
        g["rules"].append(r)
    cur.close(); conn.close()
    _RULES_CACHE["t"] = time.time()
    _RULES_CACHE["data"] = groups
    return groups


def _match_score(theta, lo, hi):
    """区间内=1，区间外 30° 线性衰减到 0（比“在/不在”二值更好切换）"""
    if theta is None:
        return 0.0
    if lo <= theta <= hi:
        return 1.0
    d = (lo - theta) if theta < lo else (theta - hi)
    return max(0.0, 1.0 - d / 30.0)


def recognize_pose(kp: List[List[float]], front_leg: Optional[str] = None):
    groups = _all_rules_grouped()
    out = []
    for pid, g in groups.items():
        vals = [_match_score(measure_joint(r["joint_name"], kp, front_leg),
                             float(r["min_angle"]), float(r["max_angle"]))
                for r in g["rules"]]
        conf = sum(vals) / len(vals) if vals else 0.0
        out.append({"pose_id": pid, "pose_name": g["pose_name"], "confidence": round(conf, 3)})
    out.sort(key=lambda x: -x["confidence"])
    return {"best": out[0] if out and out[0]["confidence"] >= 0.6 else None, "top": out[:3]}


# ==================== 四、请求模型 ====================
class UserLogin(BaseModel):
    username: str
    password: str


class PracticeSubmit(BaseModel):
    user_id: int
    pose_id: int
    score: int
    feedback: Optional[str] = None
    duration: Optional[int] = None
    keypoint_json: Optional[str] = None
    video_path: Optional[str] = None
    score_detail_json: Optional[str] = None
    grade: Optional[str] = None


class UserInfoUpdate(BaseModel):
    nick_name: Optional[str] = None
    gender: Optional[str] = None
    age: Optional[int] = None
    height: Optional[float] = None
    weight: Optional[float] = None


class TrainingPlanCreate(BaseModel):
    user_id: int
    plan_content: str


class TrainingPlanUpdate(BaseModel):
    finish_status: int


class KeypointBody(BaseModel):
    keypoints: List[List[float]]
    front_leg: Optional[str] = None


class ScoreReq(KeypointBody):
    pose_id: int


# ==================== 五、接口 ====================
@app.get("/")
def index():
    return {"msg": "瑜伽姿态评估后端服务正常运行"}


@app.get("/pose/standard")
def get_standard_pose():
    try:
        conn = get_conn("yoga_standard_db")
        cur = conn.cursor(pymysql.cursors.DictCursor)
        cur.execute("""
            SELECT s.pose_id, s.pose_name, s.pose_en_name, s.pose_desc, s.difficulty,
                   s.keypoints_json, c.cate_name
            FROM standard_pose s
            LEFT JOIN pose_category c ON s.cate_id = c.cate_id
        """)
        res = cur.fetchall()
        cur.close(); conn.close()
        return {"code": 200, "data": res}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/pose/threshold/{pose_id}")
def get_pose_threshold(pose_id: int):
    try:
        return {"code": 200, "data": _fetch_rules(pose_id)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


def _parse_kp_json(raw):
    if raw is None:
        return None
    try:
        v = json.loads(raw) if isinstance(raw, str) else raw
        if isinstance(v, dict):
            v = v.get("points") or v.get("keypoints") or v.get("data")
        return v
    except Exception:
        return None


def _pose_detail(pose: dict):
    pose["keypoints"] = _parse_kp_json(pose.get("keypoints_json"))
    pose["pose_image"] = pose.get("pose_image") or f"/static/poses/{pose['pose_id']}.jpg"
    pose["thresholds"] = _fetch_rules(pose["pose_id"])
    return pose


@app.get("/pose/detail/{pose_id}")
def get_pose_detail(pose_id: int):
    conn = get_conn("yoga_standard_db")
    cur = conn.cursor(pymysql.cursors.DictCursor)
    cur.execute("""
        SELECT s.*, c.cate_name
        FROM standard_pose s LEFT JOIN pose_category c ON s.cate_id = c.cate_id
        WHERE s.pose_id=%s
    """, (pose_id,))
    row = cur.fetchone()
    cur.close(); conn.close()
    if not row:
        raise HTTPException(status_code=404, detail="体式不存在")
    return {"code": 200, "data": _pose_detail(row)}


@app.get("/pose/all")
def get_all_pose_detail():
    conn = get_conn("yoga_standard_db")
    cur = conn.cursor(pymysql.cursors.DictCursor)
    cur.execute("""
        SELECT s.*, c.cate_name
        FROM standard_pose s LEFT JOIN pose_category c ON s.cate_id = c.cate_id
        ORDER BY s.pose_id
    """)
    rows = cur.fetchall()
    cur.close(); conn.close()
    return {"code": 200, "data": [_pose_detail(r) for r in rows]}


@app.post("/pose/recognize")
def recognize_api(body: KeypointBody):
    try:
        return {"code": 200, "data": recognize_pose(body.keypoints, body.front_leg)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/score/evaluate")
def score_api(body: ScoreReq):
    try:
        return {"code": 200, "data": evaluate_pose(body.pose_id, body.keypoints, body.front_leg)}
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/user/login")
def user_login(data: UserLogin):
    try:
        conn = get_conn("yoga_pose_db")
        cur = conn.cursor(pymysql.cursors.DictCursor)
        cur.execute("SELECT * FROM `user` WHERE username=%s AND password=%s AND status=1",
                    (data.username, data.password))
        user = cur.fetchone()
        cur.close(); conn.close()
        if not user:
            raise HTTPException(status_code=401, detail="账号或密码错误")
        return {"code": 200, "msg": "登录成功", "user_info": user}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/practice/submit")
def submit_practice(data: PracticeSubmit):
    try:
        conn = get_conn("yoga_pose_db")
        cur = conn.cursor()
        cur.execute("""
            INSERT INTO practice_record
              (user_id, pose_id, score, feedback, duration, keypoint_json,
               video_path, score_detail_json, grade)
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)
        """, (data.user_id, data.pose_id, data.score, data.feedback, data.duration,
              data.keypoint_json, data.video_path, data.score_detail_json, data.grade))
        conn.commit()
        cur.close(); conn.close()
        return {"code": 200, "msg": "练习记录提交成功"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/practice/history/{user_id}")
def get_user_practice_history(user_id: int):
    try:
        conn = get_conn("yoga_pose_db")
        cur = conn.cursor(pymysql.cursors.DictCursor)
        cur.execute("""
            SELECT pr.*, sp.pose_name
            FROM practice_record pr
            LEFT JOIN yoga_standard_db.standard_pose sp ON pr.pose_id = sp.pose_id
            WHERE pr.user_id=%s ORDER BY pr.practice_time DESC
        """, (user_id,))
        data = cur.fetchall()
        cur.close(); conn.close()
        return {"code": 200, "data": data}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.put("/user/update/{user_id}")
def update_user_info(user_id: int, data: UserInfoUpdate):
    try:
        conn = get_conn("yoga_pose_db")
        cur = conn.cursor()
        update_list, params = [], []
        if data.nick_name is not None: update_list.append("nick_name=%s"); params.append(data.nick_name)
        if data.gender is not None: update_list.append("gender=%s"); params.append(data.gender)
        if data.age is not None: update_list.append("age=%s"); params.append(data.age)
        if data.height is not None: update_list.append("height=%s"); params.append(data.height)
        if data.weight is not None: update_list.append("weight=%s"); params.append(data.weight)
        if not update_list:
            raise HTTPException(status_code=400, detail="没有提交要修改的字段")
        params.append(user_id)
        cur.execute(f"UPDATE `user` SET {','.join(update_list)} WHERE user_id=%s", tuple(params))
        conn.commit()
        cur.close(); conn.close()
        return {"code": 200, "msg": "用户体态信息更新成功"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/training/create")
def create_training_plan(data: TrainingPlanCreate):
    try:
        conn = get_conn("yoga_pose_db")
        cur = conn.cursor()
        cur.execute("INSERT INTO training_progress(user_id,plan_content) VALUES (%s,%s)",
                    (data.user_id, data.plan_content))
        conn.commit()
        new_id = cur.lastrowid
        cur.close(); conn.close()
        return {"code": 200, "msg": "训练计划创建成功", "progress_id": new_id}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/training/list/{user_id}")
def get_user_training_list(user_id: int):
    try:
        conn = get_conn("yoga_pose_db")
        cur = conn.cursor(pymysql.cursors.DictCursor)
        cur.execute("SELECT * FROM training_progress WHERE user_id=%s ORDER BY create_time DESC", (user_id,))
        res = cur.fetchall()
        cur.close(); conn.close()
        return {"code": 200, "data": res}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.put("/training/status/{progress_id}")
def update_plan_status(progress_id: int, data: TrainingPlanUpdate):
    try:
        conn = get_conn("yoga_pose_db")
        cur = conn.cursor()
        cur.execute("UPDATE training_progress SET finish_status=%s WHERE progress_id=%s",
                    (data.finish_status, progress_id))
        conn.commit()
        cur.close(); conn.close()
        return {"code": 200, "msg": "状态修改成功"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# 可选：用 FastAPI 直接托管 static 目录（放 static/poses/1.jpg ...）
if os.path.isdir("static"):
    from fastapi.staticfiles import StaticFiles
    app.mount("/static", StaticFiles(directory="static"), name="static")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
