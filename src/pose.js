import { FilesetResolver, PoseLandmarker } from
  "https://fastly.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const WASM_PATH = "https://fastly.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm";

export const MODELS = {
  lite: "./models/pose_landmarker_lite.task",
  full: "./models/pose_landmarker_full.task"
};

export async function createPoseLandmarker({ quality = "lite" } = {}) {
  const fileset = await FilesetResolver.forVisionTasks(WASM_PATH);

  const build = (delegate) => PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MODELS[quality], delegate },
    runningMode: "VIDEO",
    numPoses: 1,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
    outputSegmentationMasks: true          // ← 新增，才能拿到人体轮廓
  });

  try {
    return await build("GPU");
  } catch (e) {
    console.warn("[pose] GPU delegate 不可用，回退 CPU:", e);
    return await build("CPU");
  }
}

export async function openCamera({ facing = "user", width = 960, height = 540 } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("当前环境不支持摄像头（需 https 或 localhost）");
  }
  return navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      facingMode: facing,
      width: { ideal: width },
      height: { ideal: height },
      frameRate: { ideal: 30, max: 30 }
    }
  });
}
