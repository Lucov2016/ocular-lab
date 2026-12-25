import {
  FaceLandmarker,
  FilesetResolver
} from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';

/**
 * Filtro adaptativo (estilo One-Euro simplificado):
 * suaviza forte quando parado (zero tremor), acelera em sacadas rápidas.
 */
class AdaptiveFilter {
  constructor() {
    this.value = null;
  }

  reset() {
    this.value = null;
  }

  filter(next, smoothness = 0.65, deadzone = 0.008) {
    if (this.value === null) {
      this.value = next;
      return next;
    }
    const delta = Math.abs(next - this.value);
    // Zona morta: ignora micro-tremor natural da câmera quando o olhar está fixo
    if (delta < deadzone) {
      return this.value;
    }
    const adaptiveAlpha = Math.min(1, Math.max(0.05, (1 - smoothness) + delta * 1.55));
    this.value = this.value + adaptiveAlpha * (next - this.value);
    return this.value;
  }
}

/**
 * Resolve sistema linear NxN por eliminação de Gauss com pivoteamento parcial.
 */
function solveLinearNxN(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < n; i++) {
    let maxRow = i;
    for (let k = i + 1; k < n; k++) {
      if (Math.abs(M[k][i]) > Math.abs(M[maxRow][i])) maxRow = k;
    }
    [M[i], M[maxRow]] = [M[maxRow], M[i]];
    const pivot = M[i][i];
    if (Math.abs(pivot) < 1e-9) return null;
    for (let j = i; j <= n; j++) M[i][j] /= pivot;
    for (let k = 0; k < n; k++) {
      if (k !== i) {
        const factor = M[k][i];
        for (let j = i; j <= n; j++) M[k][j] -= factor * M[i][j];
      }
    }
  }
  return M.map((row) => row[n]);
}

/**
 * Regressão Ridge multivariada: aprende os pesos ideais para [1, eyeX, eyeY, yaw, pitch].
 */
function fitRidge(samples, featureFn, targetKey, lambda = 0.004) {
  const dim = featureFn(samples[0]).length;
  const XtX = Array.from({ length: dim }, () => Array(dim).fill(0));
  const Xty = Array(dim).fill(0);

  for (const s of samples) {
    const x = featureFn(s);
    const y = s[targetKey];
    for (let i = 0; i < dim; i++) {
      Xty[i] += x[i] * y;
      for (let j = 0; j < dim; j++) {
        XtX[i][j] += x[i] * x[j];
      }
    }
  }

  // Regularização Ridge (não penaliza o bias x[0])
  for (let i = 1; i < dim; i++) {
    XtX[i][i] += lambda;
  }

  return solveLinearNxN(XtX, Xty);
}

/**
 * Detector de Piscada Dupla com histerese e janela de tempo.
 */
class DoubleBlinkDetector {
  constructor() {
    this.isClosed = false;
    this.closedAt = 0;
    this.firstBlinkAt = 0;
    this.cooldownUntil = 0;
    this.state = 'idle'; // idle | first_blink | triggered
  }

  update(blinkScore, now, { threshold = 0.42, windowMs = 650 }) {
    const closeThresh = threshold;
    const openThresh = Math.max(0.12, threshold - 0.14);

    if (now < this.cooldownUntil) {
      return { event: null, state: 'triggered' };
    }

    if (this.firstBlinkAt > 0 && now - this.firstBlinkAt > windowMs) {
      this.firstBlinkAt = 0;
      this.state = 'idle';
    }

    let event = null;

    if (!this.isClosed && blinkScore >= closeThresh) {
      this.isClosed = true;
      this.closedAt = now;
    } else if (this.isClosed && blinkScore <= openThresh) {
      this.isClosed = false;
      const duration = now - this.closedAt;

      if (duration >= 40 && duration <= 450) {
        if (this.firstBlinkAt === 0) {
          this.firstBlinkAt = now;
          this.state = 'first_blink';
          event = 'first_blink';
        } else if (now - this.firstBlinkAt <= windowMs) {
          this.firstBlinkAt = 0;
          this.state = 'triggered';
          this.cooldownUntil = now + 450;
          event = 'double_blink';
        }
      }
    }

    if (this.state === 'triggered' && now >= this.cooldownUntil) {
      this.state = 'idle';
    }

    return { event, state: this.state };
  }
}

export class EyeEngine {
  constructor({ videoEl, canvasEl, onFrame }) {
    this.videoEl = videoEl;
    this.canvasEl = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.onFrame = onFrame;

    this.landmarker = null;
    this.running = false;
    this.rafId = null;

    this.trackMode = 'hybrid'; // hybrid | eyes | head
    this.smoothness = 0.65;
    this.blinkThreshold = 0.42;
    this.blinkWindowMs = 650;

    // Crop regional / Auto-Zoom com trava de calibração (evita distorcer yaw/pitch após calibrar!)
    this.autoFollowZoom = true;
    this.roi = { cx: 0.5, cy: 0.5, scale: 1.0 };
    this.roiLocked = false; // Trava o recorte ao iniciar calibração para manter geometria 100% fiel
    this.lockedRoi = null;
    this.missedFrames = 0;

    this.cropZoom = 1.0; // Usado quando autoFollowZoom = false (modo manual)
    this.cropX = 0.5;
    this.cropY = 0.25;
    this.cropCanvas = document.createElement('canvas');
    this.cropCtx = this.cropCanvas.getContext('2d', { willReadFrequently: false });

    this.filterX = new AdaptiveFilter();
    this.filterY = new AdaptiveFilter();
    this.blinkDetector = new DoubleBlinkDetector();

    this.calX = null;
    this.calY = null;
    this.calStats = null;
    this.calCenter = null;
    this.driftOffset = { eyeX: 0, eyeY: 0, yaw: 0, pitch: 0 };
    this.calAccuracyPct = null;
    this.isCalibrated = false;

    // Histórico recente de posições estáveis para travar a mira ANTES da piscada começar
    this.posHistory = [];
    this.frozenPos = null;
    this.freezeUntil = 0;
    this.prevBlinkAvg = 0;

    this.lastFeatures = null;
    this.lastVideoTime = -1;
    this.fpsCounter = { frames: 0, last: performance.now(), fps: 0 };
  }

  async init(onStatus) {
    onStatus?.('Carregando modelo MediaPipe Face Landmarker...');
    const vision = await FilesetResolver.forVisionTasks(
      'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
    );

    this.landmarker = await FaceLandmarker.createFromOptions(vision, {
      baseOptions: {
        modelAssetPath:
          'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
        delegate: 'GPU'
      },
      runningMode: 'VIDEO',
      numFaces: 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true
    });

    onStatus?.('Solicitando câmera frontal (campo vertical máximo 4:3)...');
    const isPortrait = window.innerHeight >= window.innerWidth;
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: 'user',
        // No celular em retrato, pedir 4:3 vertical (3:4) evita que o Android corte o topo e a base do sensor!
        width: { ideal: isPortrait ? 720 : 960 },
        height: { ideal: isPortrait ? 960 : 720 }
      },
      audio: false
    });

    // Se a câmera suportar zoom óptico/digital, força a abertura mais ampla (mínimo zoom)
    try {
      const track = stream.getVideoTracks()[0];
      const caps = track.getCapabilities?.();
      if (caps?.zoom && typeof caps.zoom.min === 'number') {
        await track.applyConstraints({ advanced: [{ zoom: caps.zoom.min }] });
      }
    } catch {
      // Alguns dispositivos não suportam constraint de zoom
    }

    this.videoEl.srcObject = stream;
    await this.videoEl.play();

    this.canvasEl.width = this.videoEl.videoWidth || 720;
    this.canvasEl.height = this.videoEl.videoHeight || 960;

    this.running = true;
    onStatus?.('Câmera ativa! Faça a calibração de 9 pontos para máxima precisão.');
    this._loop();
  }

  stop() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    const stream = this.videoEl.srcObject;
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      this.videoEl.srcObject = null;
    }
  }

  _applyDriftOffset(f) {
    return {
      eyeX: f.eyeX - this.driftOffset.eyeX,
      eyeY: f.eyeY - this.driftOffset.eyeY,
      yaw: f.yaw - this.driftOffset.yaw,
      pitch: f.pitch - this.driftOffset.pitch
    };
  }

  lockRoiForCalibration() {
    this.roiLocked = true;
    this.lockedRoi = { ...this.roi };
  }

  unlockRoi() {
    this.roiLocked = false;
    this.lockedRoi = null;
  }

  _rawFeatureArray(f, applyDrift = false) {
    const src = applyDrift ? this._applyDriftOffset(f) : f;
    if (this.trackMode === 'eyes') {
      return [src.eyeX, src.eyeY];
    }
    if (this.trackMode === 'head') {
      return [src.yaw, src.pitch];
    }
    // Híbrido limpo (sem termo quadrático que causa overfitting fora dos pontos)
    return [src.eyeX, src.eyeY, src.yaw, src.pitch];
  }

  _standardizedVector(f, applyDrift = false) {
    const raw = this._rawFeatureArray(f, applyDrift);
    if (!this.calStats) return [1, ...raw];
    const normed = raw.map((v, i) => (v - this.calStats.mean[i]) / this.calStats.std[i]);
    return [1, ...normed];
  }

  calibrateFromSamples(samples) {
    if (!samples || samples.length < 5) return { ok: false, accuracyPct: 0 };

    // Zera qualquer offset de drift anterior e salva a amostra do centro (passo 0)
    this.driftOffset = { eyeX: 0, eyeY: 0, yaw: 0, pitch: 0 };
    this.calCenter = {
      eyeX: samples[0].eyeX,
      eyeY: samples[0].eyeY,
      yaw: samples[0].yaw,
      pitch: samples[0].pitch
    };

    // 1. Padronização Z-Score (crucial para equilibrar escalas de olho vs cabeça)
    const rawList = samples.map((s) => this._rawFeatureArray(s, false));
    const dim = rawList[0].length;
    const mean = Array(dim).fill(0);
    const std = Array(dim).fill(0);

    for (const r of rawList) {
      for (let i = 0; i < dim; i++) mean[i] += r[i] / rawList.length;
    }
    for (const r of rawList) {
      for (let i = 0; i < dim; i++) {
        const d = r[i] - mean[i];
        std[i] += (d * d) / rawList.length;
      }
    }
    for (let i = 0; i < dim; i++) {
      std[i] = Math.max(1e-3, Math.sqrt(std[i]));
    }
    this.calStats = { mean, std };

    // 2. Regressão Ridge padronizada (regularização firme para nunca distorcer fora dos 9 pontos)
    const fn = (s) => this._standardizedVector(s, false);
    const wx = fitRidge(samples, fn, 'tx', 0.25);
    const wy = fitRidge(samples, fn, 'ty', 0.25);
    if (!wx || !wy) return { ok: false, accuracyPct: 0 };

    this.calX = wx;
    this.calY = wy;
    this.isCalibrated = true;
    this.filterX.reset();
    this.filterY.reset();

    // 3. Calcula precisão estimada (erro médio em relação à diagonal da tela)
    let errSum = 0;
    for (const s of samples) {
      const vec = fn(s);
      const px = vec.reduce((acc, v, i) => acc + v * wx[i], 0);
      const py = vec.reduce((acc, v, i) => acc + v * wy[i], 0);
      errSum += Math.hypot(px - s.tx, py - s.ty);
    }
    const meanErr = errSum / samples.length;
    const accuracyPct = Math.round(Math.max(0, Math.min(99, (1 - meanErr * 2.2) * 100)));
    this.calAccuracyPct = accuracyPct;

    return { ok: true, accuracyPct };
  }

  /**
   * Recentragem instantânea (1 ponto): corrige o drift de mão/postura em < 1s
   * sem precisar refazer os 9 pontos de calibração!
   */
  recenterFromFeatures(currentCenter) {
    if (!this.isCalibrated || !this.calCenter) return false;
    this.driftOffset = {
      eyeX: currentCenter.eyeX - this.calCenter.eyeX,
      eyeY: currentCenter.eyeY - this.calCenter.eyeY,
      yaw: currentCenter.yaw - this.calCenter.yaw,
      pitch: currentCenter.pitch - this.calCenter.pitch
    };
    this.filterX.reset();
    this.filterY.reset();
    return true;
  }

  /**
   * Extrai orientação 3D rígida da cabeça (yaw, pitch) a partir da matriz 4x4 do MediaPipe.
   * Completamente imune a sobrancelhas, boca e piscadas!
   */
  _extractHeadPose(matrixData, landmarks) {
    if (matrixData && matrixData.length === 16) {
      // Matriz column-major 4x4: r00=m[0], r10=m[1], r20=m[2], r21=m[6], r22=m[10]
      const r20 = matrixData[2];
      const r21 = matrixData[6];
      const r22 = matrixData[10];
      const yaw = Math.asin(Math.max(-1, Math.min(1, -r20))); // esquerda/direita
      const pitch = Math.atan2(r21, r22); // cima/baixo
      // Espelhar yaw para câmera frontal espelhada
      return { yaw: -yaw, pitch };
    }

    // Fallback usando pontos rígidos (cantos externos dos olhos + ponte nasal)
    const lOuter = landmarks[33];
    const rOuter = landmarks[263];
    const noseBridge = landmarks[168];
    const noseTip = landmarks[1];
    const eyeSpan = Math.max(1e-4, Math.hypot(rOuter.x - lOuter.x, rOuter.y - lOuter.y));
    const midX = (lOuter.x + rOuter.x) * 0.5;
    const midY = (lOuter.y + rOuter.y) * 0.5;
    return {
      yaw: -(noseTip.x - midX) / eyeSpan,
      pitch: (noseTip.y - midY) / eyeSpan
    };
  }

  /**
   * Extrai vetor de olhar SEM depender de pálpebras ou sobrancelhas:
   * - Usa cantos rígidos dos olhos (33/133 e 362/263) + escala por largura do olho (não altura da pálpebra!)
   * - Combina com blendshapes de direção do olhar do MediaPipe (eyeLookIn/Out/Up/Down),
   *   que são treinados para separar olhar de movimento de sobrancelha.
   */
  _extractFeatures(landmarks, blendMap, matrixData) {
    const lOuter = landmarks[33];
    const lInner = landmarks[133];
    const lIris = landmarks[468];

    const rInner = landmarks[362];
    const rOuter = landmarks[263];
    const rIris = landmarks[473];

    // Largura rígida de cada olho (não muda com sobrancelha nem piscada)
    const lWidth = Math.max(1e-4, Math.hypot(lInner.x - lOuter.x, lInner.y - lOuter.y));
    const rWidth = Math.max(1e-4, Math.hypot(rOuter.x - rInner.x, rOuter.y - rInner.y));

    const lMidX = (lOuter.x + lInner.x) * 0.5;
    const lMidY = (lOuter.y + lInner.y) * 0.5;
    const rMidX = (rOuter.x + rInner.x) * 0.5;
    const rMidY = (rOuter.y + rInner.y) * 0.5;

    // Offset da íris relativo ao eixo rígido dos cantos (escalado pela largura!)
    const geomX = -(((lIris.x - lMidX) / lWidth) + ((rIris.x - rMidX) / rWidth)) * 0.5;
    const geomY = (((lIris.y - lMidY) / lWidth) + ((rIris.y - rMidY) / rWidth)) * 0.5;

    // Blendshapes de direção do olhar (separados de sobrancelhas/pálpebras pelo modelo neural)
    const lookRight = ((blendMap.eyeLookOutRight || 0) + (blendMap.eyeLookInLeft || 0)) * 0.5;
    const lookLeft = ((blendMap.eyeLookInRight || 0) + (blendMap.eyeLookOutLeft || 0)) * 0.5;
    const lookUp = ((blendMap.eyeLookUpLeft || 0) + (blendMap.eyeLookUpRight || 0)) * 0.5;
    const lookDown = ((blendMap.eyeLookDownLeft || 0) + (blendMap.eyeLookDownRight || 0)) * 0.5;

    // Câmera espelhada: olhar para direita física -> direita na tela
    const bsX = lookRight - lookLeft;
    const bsY = lookDown - lookUp;

    // Combinação limpa: geometria rígida + blendshapes de olhar
    const eyeX = geomX * 0.55 + bsX * 0.45;
    const eyeY = geomY * 0.45 + bsY * 0.55;

    const { yaw, pitch } = this._extractHeadPose(matrixData, landmarks);

    // Distância estimada pela largura entre os cantos externos dos olhos (33 e 263)
    const eyeSpan = Math.hypot(rOuter.x - lOuter.x, rOuter.y - lOuter.y);

    return {
      eyeX,
      eyeY,
      yaw,
      pitch,
      eyeSpan,
      lIris,
      rIris,
      nose: landmarks[1]
    };
  }

  _mapToScreen(features) {
    let nx, ny;
    if (this.isCalibrated && this.calX && this.calY) {
      const vec = this._standardizedVector(features, true);
      nx = vec.reduce((acc, v, i) => acc + v * this.calX[i], 0);
      ny = vec.reduce((acc, v, i) => acc + v * this.calY[i], 0);
    } else {
      // Mapeamento padrão antes de calibrar
      if (this.trackMode === 'eyes') {
        nx = 0.5 + features.eyeX * 1.8;
        ny = 0.5 + features.eyeY * 2.2;
      } else if (this.trackMode === 'head') {
        nx = 0.5 + features.yaw * 1.6;
        ny = 0.5 + features.pitch * 1.8;
      } else {
        nx = 0.5 + features.eyeX * 1.1 + features.yaw * 1.1;
        ny = 0.5 + features.eyeY * 1.2 + features.pitch * 1.2;
      }
    }

    nx = Math.min(1, Math.max(0, nx));
    ny = Math.min(1, Math.max(0, ny));

    const sx = this.filterX.filter(nx, this.smoothness);
    const sy = this.filterY.filter(ny, this.smoothness);

    return {
      x: sx * window.innerWidth,
      y: sy * window.innerHeight,
      nx: sx,
      ny: sy
    };
  }

  _getPreBlinkPosition(now) {
    // Busca a posição limpa ~220ms atrás (bem antes da pálpebra começar a descer em 15-30 FPS)
    const targetTime = now - 220;
    for (let i = this.posHistory.length - 1; i >= 0; i--) {
      if (this.posHistory[i].t <= targetTime) {
        return this.posHistory[i].pos;
      }
    }
    return this.posHistory[0]?.pos || this.frozenPos || { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  }

  _getCropRect(vw, vh) {
    if (this.autoFollowZoom) {
      const scale = Math.max(0.46, Math.min(1.0, this.roi.scale));
      const sw = Math.round(vw * scale);
      const sh = Math.round(vh * scale);
      const sx = Math.max(0, Math.min(vw - sw, Math.round(this.roi.cx * vw - sw / 2)));
      const sy = Math.max(0, Math.min(vh - sh, Math.round(this.roi.cy * vh - sh / 2)));
      return { sx, sy, sw, sh, zoom: 1 / scale };
    }

    const z = Math.max(1.0, Math.min(2.4, this.cropZoom));
    const sw = Math.round(vw / z);
    const sh = Math.round(vh / z);
    const maxSx = Math.max(0, vw - sw);
    const maxSy = Math.max(0, vh - sh);
    // cropX é espelhado porque a câmera frontal é exibida espelhada
    const sx = Math.round((1 - this.cropX) * maxSx);
    const sy = Math.round(this.cropY * maxSy);
    return { sx, sy, sw, sh, zoom: z };
  }

  _updateAutoFollowROI(landmarks, cropRect, vw, vh) {
    // Se o ROI está travado pela calibração, NÃO move o recorte!
    // Mover o crop após calibrar altera o centro óptico da câmera virtual do MediaPipe e destrói yaw/pitch!
    if (!this.autoFollowZoom || this.roiLocked) return;

    const ox = cropRect ? cropRect.sx : 0;
    const oy = cropRect ? cropRect.sy : 0;
    const ow = cropRect ? cropRect.sw : vw;
    const oh = cropRect ? cropRect.sh : vh;

    const toFull = (pt) => ({
      x: (ox + pt.x * ow) / vw,
      y: (oy + pt.y * oh) / vh
    });

    // Centro ancorado entre os olhos e a ponte nasal (mantém olhos e rosto inteiro com margem segura)
    const lEye = toFull(landmarks[33]);
    const rEye = toFull(landmarks[263]);
    const nose = toFull(landmarks[1]);
    const lCheek = toFull(landmarks[234]);
    const rCheek = toFull(landmarks[454]);

    const targetCx = (lEye.x + rEye.x + nose.x) / 3;
    const targetCy = ((lEye.y + rEye.y) * 0.5) * 0.65 + nose.y * 0.35;

    // Largura do rosto no sensor inteiro: ajusta o zoom para o rosto ocupar ~52% da largura do recorte
    // (dá zoom claro nos olhos mas mantém margem generosa para nunca cortar os olhos ou perder o rosto)
    const fullFaceW = Math.max(0.12, Math.hypot(rCheek.x - lCheek.x, rCheek.y - lCheek.y));
    const targetScale = Math.max(0.46, Math.min(1.0, fullFaceW / 0.52));

    // Deadzone + suavização lenta: movimentos mínimos não sacodem o recorte
    const dx = targetCx - this.roi.cx;
    const dy = targetCy - this.roi.cy;
    const ds = targetScale - this.roi.scale;

    if (Math.hypot(dx, dy) > 0.025) {
      this.roi.cx += dx * 0.12;
      this.roi.cy += dy * 0.12;
    }
    if (Math.abs(ds) > 0.03) {
      this.roi.scale += ds * 0.08;
    }
  }

  _drawOverlay(features, blinkAvg, cropRect) {
    const ctx = this.ctx;
    const w = this.canvasEl.width;
    const h = this.canvasEl.height;
    ctx.clearRect(0, 0, w, h);

    // Desenha o retângulo da região de crop (verde = Auto-Zoom, azul = Manual)
    if (cropRect && cropRect.zoom > 1.03) {
      ctx.save();
      ctx.strokeStyle = this.autoFollowZoom
        ? 'rgba(52, 211, 153, 0.92)'
        : 'rgba(56, 189, 248, 0.9)';
      ctx.lineWidth = Math.max(3, w * 0.008);
      ctx.setLineDash([12, 8]);
      ctx.strokeRect(cropRect.sx, cropRect.sy, cropRect.sw, cropRect.sh);
      ctx.restore();
    }

    if (!features) return;

    const ox = cropRect ? cropRect.sx : 0;
    const oy = cropRect ? cropRect.sy : 0;
    const ow = cropRect ? cropRect.sw : w;
    const oh = cropRect ? cropRect.sh : h;

    const drawDot = (pt, color, r = 5) => {
      ctx.beginPath();
      ctx.arc(ox + pt.x * ow, oy + pt.y * oh, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    };

    const blinkColor = blinkAvg >= this.blinkThreshold ? '#fbbf24' : '#38bdf8';
    drawDot(features.lIris, blinkColor, 6);
    drawDot(features.rIris, blinkColor, 6);
    drawDot(features.nose, '#34d399', 5);
  }

  _loop() {
    if (!this.running) return;
    const now = performance.now();

    this.fpsCounter.frames++;
    if (now - this.fpsCounter.last >= 500) {
      this.fpsCounter.fps = Math.round(
        (this.fpsCounter.frames * 1000) / (now - this.fpsCounter.last)
      );
      this.fpsCounter.frames = 0;
      this.fpsCounter.last = now;
    }

    if (
      this.landmarker &&
      this.videoEl.readyState >= 2 &&
      this.videoEl.currentTime !== this.lastVideoTime
    ) {
      this.lastVideoTime = this.videoEl.currentTime;

      const vw = this.videoEl.videoWidth || 720;
      const vh = this.videoEl.videoHeight || 960;
      let inputSource = this.videoEl;
      let cropRect = null;

      // Aplica recorte quando Auto-Zoom (com zoom > 1.03) ou Crop Manual (> 1.02) está ativo
      const wantCrop = this.autoFollowZoom ? this.roi.scale < 0.97 : this.cropZoom > 1.02;
      if (wantCrop) {
        cropRect = this._getCropRect(vw, vh);
        if (this.cropCanvas.width !== cropRect.sw || this.cropCanvas.height !== cropRect.sh) {
          this.cropCanvas.width = cropRect.sw;
          this.cropCanvas.height = cropRect.sh;
        }
        this.cropCtx.drawImage(
          this.videoEl,
          cropRect.sx, cropRect.sy, cropRect.sw, cropRect.sh,
          0, 0, cropRect.sw, cropRect.sh
        );
        inputSource = this.cropCanvas;
      }

      const results = this.landmarker.detectForVideo(inputSource, now);
      const faceFound = results.faceLandmarks && results.faceLandmarks.length > 0;

      if (faceFound) {
        this.missedFrames = 0;
        const landmarks = results.faceLandmarks[0];
        this._updateAutoFollowROI(landmarks, cropRect, vw, vh);

        const blendMap = {};
        const shapes = results.faceBlendshapes?.[0]?.categories;
        if (shapes) {
          for (const s of shapes) {
            blendMap[s.categoryName] = s.score;
          }
        }

        const blinkL = blendMap.eyeBlinkLeft || 0;
        const blinkR = blendMap.eyeBlinkRight || 0;
        const blinkAvg = (blinkL + blinkR) * 0.5;
        const blinkRising = blinkAvg - this.prevBlinkAvg > 0.035;
        this.prevBlinkAvg = blinkAvg;

        const matrixData = results.facialTransformationMatrixes?.[0]?.data || null;
        const features = this._extractFeatures(landmarks, blendMap, matrixData);
        this.lastFeatures = features;

        const blinkResult = this.blinkDetector.update(blinkAvg, now, {
          threshold: this.blinkThreshold,
          windowMs: this.blinkWindowMs
        });

        // ANTI-AUTO-SABOTAGEM NA PISCADA (retomada limpa):
        // 1. Trava assim que a pálpebra começa a mexer (> 0.10 ou subindo), usando posição de ~220ms antes.
        // 2. Mantém travado durante 1ª piscada, intervalo first_blink e 2ª piscada.
        // 3. No disparo do double_blink, NÃO reseta o filtro (evita absorver frame sujo da pálpebra abrindo):
        //    aguarda os olhos abrirem completamente (< 0.09) e retoma suavemente!
        const eyelidMoving = blinkAvg > 0.10 || blinkRising;
        const waitingSecondBlink = blinkResult.state === 'first_blink';

        let screenPos;
        if (blinkResult.event === 'double_blink') {
          screenPos = this.frozenPos || this._getPreBlinkPosition(now);
          this.freezeUntil = now + 120;
          this.posHistory = [];
        } else if (eyelidMoving || waitingSecondBlink) {
          if (!this.frozenPos) {
            this.frozenPos = this._getPreBlinkPosition(now);
          }
          this.freezeUntil = Math.max(this.freezeUntil, now + 90);
          screenPos = this.frozenPos;
        } else if (now < this.freezeUntil && this.frozenPos) {
          screenPos = this.frozenPos;
        } else {
          this.frozenPos = null;
          screenPos = this._mapToScreen(features);
          this.posHistory.push({ t: now, pos: screenPos });
          while (this.posHistory.length > 2 && now - this.posHistory[0].t > 450) {
            this.posHistory.shift();
          }
        }

        this._drawOverlay(features, blinkAvg, cropRect);

        this.onFrame?.({
          faceFound: true,
          x: screenPos.x,
          y: screenPos.y,
          features,
          blinkL,
          blinkR,
          blinkAvg,
          blinkEvent: blinkResult.event,
          blinkState: blinkResult.state,
          fps: this.fpsCounter.fps,
          zoom: cropRect ? cropRect.zoom : 1.0,
          roiLocked: this.roiLocked,
          isCalibrated: this.isCalibrated
        });
      } else {
        this.missedFrames++;
        // Se NÃO estiver travado pela calibração e perder o rosto, abre o zoom para reencontrar
        if (this.autoFollowZoom && !this.roiLocked && this.missedFrames >= 6) {
          this.roi.scale = Math.min(1.0, this.roi.scale + 0.12);
          this.roi.cx += (0.5 - this.roi.cx) * 0.15;
          this.roi.cy += (0.5 - this.roi.cy) * 0.15;
        }
        this._drawOverlay(null, 0, cropRect);
        this.onFrame?.({
          faceFound: false,
          fps: this.fpsCounter.fps,
          isCalibrated: this.isCalibrated
        });
      }
    }

    this.rafId = requestAnimationFrame(() => this._loop());
  }
}
