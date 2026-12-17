# Yoga Coach 瑜伽姿态检测系统

基于 MediaPipe Tasks Vision（pose_landmarker_lite）+ 原生 JS 模块 + PWA 的瑜伽姿态检测系统。
前端实时检测人体关键点，结合后端 FastAPI + MySQL 的动作标准库进行评分、体式自动识别与语音提示。

## 功能

- 摄像头实时姿态检测（MediaPipe Pose Landmarker）
- 关节角度计算 + 平滑处理
- 按数据库 `pose_angle_standard` 区间逐项评分、给扣分原因
- 体式自动识别与切换（后端 `/pose/recognize`）
- 定格截图 + 关键点角度标注
- 语音播报（`assets/voice/`）、Presentation API 投屏（`cast.html`）
- Web Bluetooth 心率带
- 登录/个人资料/历史记录

## 目录结构

```
index.html / login.html / cast.html   前端页面
sw.js / manifest.json / icon-*.png    PWA
src/                                  前端模块（main、pose、scorer、dbScore、api 等）
assets/poses/                         体式参考图
assets/voice/                         语音资源
models/pose_landmarker_lite.task      MediaPipe 姿态模型
main.py                               后端 FastAPI（8000 端口）
```

## 运行

### 后端（Python + MySQL）

1. 安装依赖：`pip install fastapi uvicorn pymysql`
2. 准备数据库：`yoga_standard_db`（动作标准库）与 `yoga_pose_db`（业务库），
   需要的表：`standard_pose`、`pose_angle_standard`、`practice_record`、`user`。
3. 修改 `main.py` 顶部 `DB_CONFIG` 为本机 MySQL 账号密码。
4. 启动：`python main.py`（默认 http://localhost:8000，reload=True）。

### 前端

用任意静态服务器托管项目根目录，然后访问 `index.html`，例如：

```
python -m http.server 8080
```

浏览器打开 http://localhost:8080/index.html ，允许摄像头权限。

## 接口约定

- 所有接口统一返回 `{ code: 200, data: ... }`
- `POST /score/evaluate`：请求 `{ pose_id, keypoints(18点 OpenPose 序), front_leg? }`，
  返回 `score / grade / items[] / feedback`
- `POST /pose/recognize`：返回 top3 体式及置信度

## 注意

- 数据库密码请在本机修改，不要提交真实生产密码。
- 证书私钥（`*.pem` / `*.key`）、内网穿透工具（`cpolar.exe` / `cloudflared.exe`）已在 `.gitignore` 中排除。
