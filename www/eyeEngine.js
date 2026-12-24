import {
  FaceLandmarker,
  FilesetResolver
} from 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';

/**
 * Filtro simples de suavização adaptativa (estilo One-Euro simplificado):
 * quando o movimento é pequeno, suaviza bastante (elimina tremor);
 * quando há um movimento rápido de olhar (sacada), responde rápido.
 */
class AdaptiveFilter {
  constructor() {
    this.value = null;
  }

  reset() {
    this.value = null;
  }

  filter(next, smoothness = 0.65) {
    if (this.value === null) {
      this.value = next;
      return next;
    }
    const delta = Math.abs(next - this.value);
    // Se o salto for grande (sacada), reduz a inércia para resposta rápida
    const adaptiveAlpha = Math.min(1, Math.max(0.06, (1 - smoothness) + delta * 1.4));
    this.value = this.value + adaptiveAlpha * (next - this.value);
    return this.value;
  }
}

/**
 * Regressão linear (mínimos quadrados) 2D -> 1D:
 * mapeia [1, fx, fy] -> coordenada normalizada da tela [0..1].
 */
function solveLinear3x3(A, b) {
  const M = A.map((row, i) => [...row, b[i]]);
  const n = 3;
  for (let i = 0; i < n; i++) {
    let maxRow = i;
    for (let k = i + 1; k < n; k++) {
      if (Math.abs(M[k][i]) > Math.abs(M[maxRow][i])) maxRow = k;
    }
    [M[i], M[maxRow]] = [M[maxRow], M[i]];
    const pivot = M[i][i];
    if (Math.abs(pivot) < 1e-8) return null;
    for (let j = i; j <= n; j++) M[i][j] /= pivot;
    for (let k = 0; k < n; k++) {
      if (k !== i) {
        const factor = M[k][i];
        for (let j = i; j <= n; j++) M[k][j] -= factor * M[i][j];
      }
    }
  }
  return [M[0][3], M[1][3], M[2][3]];
}

function fitAffine(samples, targetKey) {
  // Normal equations: (X^T X) w = X^T y
  const XtX = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0]
  ];
  const Xty = [0, 0, 0];

  for (const s of samples) {
    const x = [1, s.fx, s.fy];
    const y = s[targetKey];
    for (let i = 0; i < 3; i++) {
      Xty[i] += x[i] * y;
      for (let j = 0; j < 3; j++) {
        XtX[i][j] += x[i] * x[j];
      }
    }
  }
  // Pequena regularização (ridge) para estabilidade numérica
  XtX[1][1] += 1e-4;
  XtX[2][2] += 1e-4;
  return solveLinear3x3(XtX, Xty);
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

    // Expira a primeira piscada se passou da janela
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

      // Piscada válida: entre 45ms e 420ms (evita ruído e olho fechado dormindo)
      if (duration >= 45 && duration <= 420) {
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

    this.filterX = new AdaptiveFilter();
    this.filterY = new AdaptiveFilter();
    this.blinkDetector = new DoubleBlinkDetector();

    // Coeficientes de calibração (mapeamento afim)
    this.calX = null;
    this.calY = null;
    this.isCalibrated = false;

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
      outputFacialTransformationMatrixes: false
    });

    onStatus?.('Solicitando acesso à câmera frontal...');
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: 'user',
        width: { ideal: 640 },
        height: { ideal: 480 }
      },
      audio: false
    });

    this.videoEl.srcObject = stream;
    await this.videoEl.play();

    this.canvasEl.width = this.videoEl.videoWidth || 640;
    this.canvasEl.height = this.videoEl.videoHeight || 480;

    this.running = true;
    onStatus?.('Câmera ativa! Clique em "Calibrar Olhar" para maior precisão.');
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

  calibrateFromSamples(samples) {
    if (!samples || samples.length < 4) return false;
    const wx = fitAffine(samples, 'tx');
    const wy = fitAffine(samples, 'ty');
    if (!wx || !wy) return false;
    this.calX = wx;
    this.calY = wy;
    this.isCalibrated = true;
    this.filterX.reset();
    this.filterY.reset();
    return true;
  }

  _extractFeatures(landmarks) {
    // Olho esquerdo (perspectiva do modelo): cantos 33 e 133, pálpebras 159 e 145, íris 468
    // Olho direito: cantos 362 e 263, pálpebras 386 e 374, íris 473
    const lOuter = landmarks[33];
    const lInner = landmarks[133];
    const lTop = landmarks[159];
    const lBot = landmarks[145];
    const lIris = landmarks[468];

    const rInner = landmarks[362];
    const rOuter = landmarks[263];
    const rTop = landmarks[386];
    const rBot = landmarks[374];
    const rIris = landmarks[473];

    // Posição normalizada da íris dentro da abertura do olho [0..1]
    const lEyeX = (lIris.x - lOuter.x) / Math.max(1e-4, lInner.x - lOuter.x);
    const rEyeX = (rIris.x - rInner.x) / Math.max(1e-4, rOuter.x - rInner.x);
    const eyeX = (lEyeX + rEyeX) * 0.5;

    const lEyeY = (lIris.y - lTop.y) / Math.max(1e-4, lBot.y - lTop.y);
    const rEyeY = (rIris.y - rTop.y) / Math.max(1e-4, rBot.y - rTop.y);
    const eyeY = (lEyeY + rEyeY) * 0.5;

    // Orientação aproximada da cabeça usando nariz (1) em relação às bordas do rosto (234, 454, 10, 152)
    const nose = landmarks[1];
    const leftCheek = landmarks[234];
    const rightCheek = landmarks[454];
    const forehead = landmarks[10];
    const chin = landmarks[152];

    const headX = (nose.x - leftCheek.x) / Math.max(1e-4, rightCheek.x - leftCheek.x);
    const headY = (nose.y - forehead.y) / Math.max(1e-4, chin.y - forehead.y);

    // Espelhar eixo X porque a câmera frontal é espelhada para o usuário
    const mirroredEyeX = 1 - eyeX;
    const mirroredHeadX = 1 - headX;

    let fx, fy;
    if (this.trackMode === 'eyes') {
      fx = mirroredEyeX;
      fy = eyeY;
    } else if (this.trackMode === 'head') {
      fx = mirroredHeadX;
      fy = headY;
    } else {
      // Híbrido: combina movimento da íris + leve movimento natural da cabeça
      fx = mirroredEyeX * 0.55 + mirroredHeadX * 0.45;
      fy = eyeY * 0.45 + headY * 0.55;
    }

    return { fx, fy, lIris, rIris, nose };
  }

  _mapToScreen(fx, fy) {
    let nx, ny;
    if (this.isCalibrated && this.calX && this.calY) {
      nx = this.calX[0] + this.calX[1] * fx + this.calX[2] * fy;
      ny = this.calY[0] + this.calY[1] * fx + this.calY[2] * fy;
    } else {
      // Mapeamento padrão aproximado antes de calibrar
      const gainX = this.trackMode === 'eyes' ? 3.2 : 2.6;
      const gainY = this.trackMode === 'eyes' ? 3.2 : 2.8;
      nx = 0.5 + (fx - 0.5) * gainX;
      ny = 0.5 + (fy - 0.5) * gainY;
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

  _drawOverlay(features, blinkL, blinkR) {
    const ctx = this.ctx;
    const w = this.canvasEl.width;
    const h = this.canvasEl.height;
    ctx.clearRect(0, 0, w, h);

    if (!features) return;

    const drawDot = (pt, color, r = 4) => {
      ctx.beginPath();
      ctx.arc(pt.x * w, pt.y * h, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    };

    const blinkColor = (blinkL + blinkR) * 0.5 >= this.blinkThreshold ? '#fbbf24' : '#38bdf8';
    drawDot(features.lIris, blinkColor, 5);
    drawDot(features.rIris, blinkColor, 5);
    drawDot(features.nose, '#34d399', 4);
  }

  _loop() {
    if (!this.running) return;
    const now = performance.now();

    // FPS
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
      const results = this.landmarker.detectForVideo(this.videoEl, now);

      const faceFound = results.faceLandmarks && results.faceLandmarks.length > 0;

      if (faceFound) {
        const landmarks = results.faceLandmarks[0];
        const features = this._extractFeatures(landmarks);
        this.lastFeatures = features;

        // Blendshapes de piscada
        let blinkL = 0;
        let blinkR = 0;
        const shapes = results.faceBlendshapes?.[0]?.categories;
        if (shapes) {
          for (const s of shapes) {
            if (s.categoryName === 'eyeBlinkLeft') blinkL = s.score;
            else if (s.categoryName === 'eyeBlinkRight') blinkR = s.score;
          }
        }

        // Usa a média dos dois olhos (piscada simultânea natural)
        const blinkAvg = (blinkL + blinkR) * 0.5;
        const blinkResult = this.blinkDetector.update(blinkAvg, now, {
          threshold: this.blinkThreshold,
          windowMs: this.blinkWindowMs
        });

        // Enquanto os olhos estão fechados no meio da piscada, congela o cursor
        // para não "puxar" para baixo ao piscar!
        let screenPos = this._lastScreenPos;
        if (blinkAvg < this.blinkThreshold * 0.75 || !screenPos) {
          screenPos = this._mapToScreen(features.fx, features.fy);
          this._lastScreenPos = screenPos;
        }

        this._drawOverlay(features, blinkL, blinkR);

        this.onFrame?.({
          faceFound: true,
          x: screenPos.x,
          y: screenPos.y,
          features,
          blinkL,
          blinkR,
          blinkEvent: blinkResult.event,
          blinkState: blinkResult.state,
          fps: this.fpsCounter.fps,
          isCalibrated: this.isCalibrated
        });
      } else {
        this._drawOverlay(null, 0, 0);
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
