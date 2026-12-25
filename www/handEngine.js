import {
  HandLandmarker,
  FilesetResolver
} from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';

function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Motor de Gestos de Mão (MediaPipe HandLandmarker):
 * - 1 dedo indicador esticado sozinho -> Scroll aéreo (arrastar sem tocar na tela)
 * - Pinça (polegar + indicador afastando/aproximando) -> Zoom In / Zoom Out
 */
export class HandEngine {
  constructor({ videoEl, onGesture }) {
    this.videoEl = videoEl;
    this.onGesture = onGesture;

    this.landmarker = null;
    this.loading = false;
    this.enabled = false;
    this.rafId = null;

    this.lastRunAt = 0;
    this.prevIndexY = null;
    this.prevPinchNorm = null;
    this.activeGesture = 'none';
  }

  async enable(onStatus) {
    if (this.enabled) return true;
    if (!this.landmarker && !this.loading) {
      this.loading = true;
      try {
        onStatus?.('Carregando detector de gestos de mão...');
        const vision = await FilesetResolver.forVisionTasks(
          'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
        );
        this.landmarker = await HandLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath:
              'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
            delegate: 'GPU'
          },
          runningMode: 'VIDEO',
          numHands: 1,
          minHandDetectionConfidence: 0.6,
          minHandPresenceConfidence: 0.6,
          minTrackingConfidence: 0.6
        });
      } finally {
        this.loading = false;
      }
    }

    this.enabled = true;
    this.prevIndexY = null;
    this.prevPinchNorm = null;
    this._loop();
    return true;
  }

  disable() {
    this.enabled = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.prevIndexY = null;
    this.prevPinchNorm = null;
    if (this.activeGesture !== 'none') {
      this.activeGesture = 'none';
      this.onGesture?.({ type: 'none' });
    }
  }

  _classifyAndProcess(lm) {
    const wrist = lm[0];
    const palmSize = Math.max(0.05, dist2D(wrist, lm[9]));

    const isExtended = (tipIdx, pipIdx) =>
      dist2D(wrist, lm[tipIdx]) > dist2D(wrist, lm[pipIdx]) * 1.15;
    const isFolded = (tipIdx, pipIdx) =>
      dist2D(wrist, lm[tipIdx]) < dist2D(wrist, lm[pipIdx]) * 1.06;

    const indexUp = isExtended(8, 6);
    const middleUp = isExtended(12, 10);
    const ringUp = isExtended(16, 14);
    const pinkyUp = isExtended(20, 18);

    const middleFolded = isFolded(12, 10);
    const ringFolded = isFolded(16, 14);
    const pinkyFolded = isFolded(20, 18);

    // 1. GESTURE: 1 dedo indicador esticado sozinho -> Scroll aéreo
    if (indexUp && middleFolded && ringFolded && pinkyFolded) {
      const y = lm[8].y;
      let scrollDelta = 0;
      if (this.prevIndexY !== null) {
        const dy = y - this.prevIndexY;
        // Ignora micro-ruído; arrastar dedo para cima -> rola página para baixo (como toque)
        if (Math.abs(dy) > 0.004) {
          scrollDelta = Math.round(-dy * 1450);
        }
      }
      this.prevIndexY = y;
      this.prevPinchNorm = null;
      this.activeGesture = 'scroll';
      this.onGesture?.({ type: 'scroll', scrollDelta });
      return;
    }

    // 2. GESTURE: Pinça (polegar + indicador com pelo menos médio ou anelar estendido para evitar falso positivo)
    if ((middleUp || ringUp || pinkyUp) && dist2D(lm[4], lm[8]) / palmSize < 1.35) {
      const pinchNorm = dist2D(lm[4], lm[8]) / palmSize;
      let zoomDelta = 0;
      if (this.prevPinchNorm !== null) {
        const dp = pinchNorm - this.prevPinchNorm;
        if (Math.abs(dp) > 0.018) {
          zoomDelta = Math.max(-0.15, Math.min(0.15, dp * 1.15));
        }
      }
      this.prevPinchNorm = pinchNorm;
      this.prevIndexY = null;
      this.activeGesture = 'pinch';
      this.onGesture?.({ type: 'pinch', zoomDelta });
      return;
    }

    // Nenhum gesto ativo
    this.prevIndexY = null;
    this.prevPinchNorm = null;
    if (this.activeGesture !== 'none') {
      this.activeGesture = 'none';
      this.onGesture?.({ type: 'none' });
    }
  }

  _loop() {
    if (!this.enabled) return;
    const now = performance.now();

    // ~16 FPS (a cada ~60ms) para manter o rastreamento ocular em máxima fluidez
    if (
      this.landmarker &&
      this.videoEl.readyState >= 2 &&
      now - this.lastRunAt >= 60
    ) {
      this.lastRunAt = now;
      const results = this.landmarker.detectForVideo(this.videoEl, now);
      if (results.landmarks && results.landmarks.length > 0) {
        this._classifyAndProcess(results.landmarks[0]);
      } else {
        this.prevIndexY = null;
        this.prevPinchNorm = null;
        if (this.activeGesture !== 'none') {
          this.activeGesture = 'none';
          this.onGesture?.({ type: 'none' });
        }
      }
    }

    this.rafId = requestAnimationFrame(() => this._loop());
  }
}
