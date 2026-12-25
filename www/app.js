import { EyeEngine } from './eyeEngine.js';
import { HandEngine } from './handEngine.js';

// --- Áudio Sintetizado (Web Audio API, sem arquivos externos) ---
const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
let soundEnabled = true;

function playTone(freq, duration = 0.08, type = 'sine', volume = 0.12) {
  if (!soundEnabled) return;
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, audioCtx.currentTime);
  gain.gain.setValueAtTime(volume, audioCtx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + duration);
  osc.connect(gain);
  gain.connect(audioCtx.destination);
  osc.start();
  osc.stop(audioCtx.currentTime + duration);
}

function speakText(text) {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = 'pt-BR';
  utter.rate = 1.05;
  window.speechSynthesis.speak(utter);
}

// --- Elementos DOM ---
const cursorEl = document.getElementById('eye-cursor');
const cursorBadge = document.getElementById('cursor-badge');
const statusDot = document.getElementById('status-dot');
const statusText = document.getElementById('status-text');
const pipStatus = document.getElementById('pip-status');
const blinkPill = document.getElementById('blink-pill');
const blinkStateText = document.getElementById('blink-state-text');

const btnStart = document.getElementById('btn-start');
const btnCalibrate = document.getElementById('btn-calibrate');
const btnRecenter = document.getElementById('btn-recenter');
const btnFlip180 = document.getElementById('btn-flip-180');
const btnTogglePip = document.getElementById('btn-toggle-pip');
const cameraPip = document.getElementById('camera-pip');

const appFeedback = document.getElementById('app-feedback');
const counterLabel = document.getElementById('counter-label');

// Controles do Laboratório
const ctrlTrackMode = document.getElementById('ctrl-track-mode');
const ctrlSmooth = document.getElementById('ctrl-smooth');
const ctrlBlinkThresh = document.getElementById('ctrl-blink-thresh');
const ctrlBlinkWindow = document.getElementById('ctrl-blink-window');
const ctrlSnap = document.getElementById('ctrl-snap');
const ctrlSound = document.getElementById('ctrl-sound');
const ctrlMouseSim = document.getElementById('ctrl-mouse-sim');

const valSmooth = document.getElementById('val-smooth');
const valBlinkThresh = document.getElementById('val-blink-thresh');
const valBlinkWindow = document.getElementById('val-blink-window');
const valBlinkL = document.getElementById('val-blink-l');
const valBlinkR = document.getElementById('val-blink-r');
const barBlinkL = document.getElementById('bar-blink-l');
const barBlinkR = document.getElementById('bar-blink-r');
const telFps = document.getElementById('tel-fps');
const telXy = document.getElementById('tel-xy');
const telCal = document.getElementById('tel-cal');
const telFace = document.getElementById('tel-face');

// Calibração
const calOverlay = document.getElementById('calibration-overlay');
const calTarget = document.getElementById('cal-target');
const calStepNum = document.getElementById('cal-step-num');
const btnCancelCal = document.getElementById('btn-cancel-cal');

// --- Estado Global ---
let snapEnabled = true;
let mouseSimEnabled = false;
let currentHoverTarget = null;
let clickCounter = 0;
let lastCursorPos = { x: window.innerWidth / 2, y: window.innerHeight / 2 };

// Estado do Navegador & Mira Discreta
const EyeBrowser = window.Capacitor?.Plugins?.EyeBrowser || null;
let browserOpen = false;
let drawerOpen = false;
let watchOnlyMode = false;
let cursorConfig = {
  size: 30,
  opacity: 0.75,
  discreet: true,
  hidden: false
};

// Motor de Gestos de Mão (1 dedo = scroll, pinça = zoom)
const handEngine = new HandEngine({
  videoEl: document.getElementById('webcam'),
  onGesture: handleHandGesture
});

// --- Motor Ocular ---
const engine = new EyeEngine({
  videoEl: document.getElementById('webcam'),
  canvasEl: document.getElementById('overlay-canvas'),
  onFrame: handleEngineFrame
});

// --- Abas ---
function switchTab(tabName) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `panel-${tabName}`);
  });
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

document.getElementById('btn-go-game').addEventListener('click', () => {
  switchTab('game');
  appFeedback.textContent = 'Modo Jogo aberto! Olhe para "Iniciar Jogo" e pisque 2x.';
});

// --- Botões do Modo App ---
document.querySelectorAll('[data-speak]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const msg = btn.dataset.speak;
    speakText(msg);
    appFeedback.textContent = `Falando: "${msg}"`;
    flashCard(btn);
  });
});

document.querySelectorAll('[data-toggle]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const active = btn.classList.toggle('active-toggle');
    const label = btn.querySelector('.status-label');
    const kind = btn.dataset.toggle;
    if (kind === 'luz') {
      label.textContent = active ? 'Ligada' : 'Desligada';
      document.body.style.filter = active ? 'brightness(1.12)' : '';
    } else {
      label.textContent = active ? 'Tocando' : 'Pausada';
      if (active) playTone(523, 0.25, 'triangle', 0.14);
    }
    appFeedback.textContent = `${btn.querySelector('.card-title').textContent}: ${label.textContent}`;
    flashCard(btn);
  });
});

document.getElementById('btn-counter').addEventListener('click', (e) => {
  clickCounter++;
  counterLabel.textContent = `${clickCounter} ${clickCounter === 1 ? 'seleção' : 'seleções'}`;
  appFeedback.textContent = `Contador ocular atualizado para ${clickCounter}!`;
  flashCard(e.currentTarget);
});

function flashCard(el) {
  el.classList.remove('eye-clicked');
  void el.offsetWidth;
  el.classList.add('eye-clicked');
}

// --- Hit-Testing com Ímã (Snap-to-Target) ---
function findTargetAt(x, y) {
  const candidates = Array.from(document.querySelectorAll('[data-eye-target]')).filter((el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && el.offsetParent !== null;
  });

  // 1. Verifica acerto direto dentro do retângulo
  for (const el of candidates) {
    const r = el.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      return { el, cx: r.left + r.width / 2, cy: r.top + r.height / 2, direct: true };
    }
  }

  // 2. Se o Ímã estiver ativo, puxa para o alvo mais próximo (65px) com histerese (92px para soltar)
  if (snapEnabled) {
    const distToRect = (r) => {
      const dx = Math.max(r.left - x, 0, x - r.right);
      const dy = Math.max(r.top - y, 0, y - r.bottom);
      return Math.hypot(dx, dy);
    };

    let best = null;
    let bestDist = 65;
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      const dist = distToRect(r);
      if (dist < bestDist) {
        bestDist = dist;
        best = { el, cx: r.left + r.width / 2, cy: r.top + r.height / 2, direct: false, dist };
      }
    }

    // Histerese: se já estava travado em um alvo e ele continua dentro de 92px, mantém travado
    // a menos que outro alvo esteja claramente muito mais perto
    if (currentHoverTarget && candidates.includes(currentHoverTarget)) {
      const curRect = currentHoverTarget.getBoundingClientRect();
      const curDist = distToRect(curRect);
      if (curDist < 92 && (!best || best.el === currentHoverTarget || curDist <= best.dist + 22)) {
        return {
          el: currentHoverTarget,
          cx: curRect.left + curRect.width / 2,
          cy: curRect.top + curRect.height / 2,
          direct: false
        };
      }
    }

    return best;
  }

  return null;
}

function updateCursorAndHover(x, y) {
  lastCursorPos = { x, y };
  cursorEl.classList.remove('hidden');

  const hit = findTargetAt(x, y);
  let drawX = x;
  let drawY = y;

  if (hit) {
    // Ímã suave: puxa o cursor em direção ao centro do alvo
    if (snapEnabled) {
      drawX = x * 0.4 + hit.cx * 0.6;
      drawY = y * 0.4 + hit.cy * 0.6;
    }
    cursorEl.classList.add('snapped');
  } else {
    cursorEl.classList.remove('snapped');
  }

  cursorEl.style.transform = `translate3d(${drawX}px, ${drawY}px, 0)`;

  if (currentHoverTarget !== (hit?.el || null)) {
    if (currentHoverTarget) currentHoverTarget.classList.remove('eye-hover');
    currentHoverTarget = hit?.el || null;
    if (currentHoverTarget) currentHoverTarget.classList.add('eye-hover');
  }
}

function triggerEyeClick() {
  // No modo Só Assistir, ignora cliques por piscada dupla no site (mas permite clicar no FAB)
  if (browserOpen && !drawerOpen && watchOnlyMode && currentHoverTarget !== browserFab) {
    return;
  }

  playTone(740, 0.11, 'sine', 0.16);
  cursorEl.classList.add('clicked');
  setTimeout(() => cursorEl.classList.remove('clicked'), 240);

  if (currentHoverTarget) {
    currentHoverTarget.click();
    return;
  }

  // Se o navegador nativo está aberto e o usuário piscou 2x sobre a página, envia toque real!
  if (browserOpen && !drawerOpen && EyeBrowser) {
    EyeBrowser.tapAt({ x: lastCursorPos.x, y: lastCursorPos.y });
  }
}

// --- Callback do Motor Ocular ---
function handleEngineFrame(data) {
  telFps.textContent = data.fps ?? 0;
  telCal.textContent = data.isCalibrated ? 'Calibrado (9 pts)' : 'Padrão (sem cal.)';
  telFace.textContent = data.faceFound ? 'Detectado' : 'Ausente';

  if (!data.faceFound) {
    pipStatus.textContent = 'Rosto não detectado';
    blinkStateText.textContent = 'Sem rosto';
    return;
  }

  pipStatus.textContent = `${data.fps} FPS • ${(data.zoom || 1).toFixed(1)}×${data.roiLocked ? ' 🔒' : ''}`;

  // Medidores de piscada
  valBlinkL.textContent = data.blinkL.toFixed(2);
  valBlinkR.textContent = data.blinkR.toFixed(2);
  barBlinkL.style.width = `${Math.min(100, data.blinkL * 100)}%`;
  barBlinkR.style.width = `${Math.min(100, data.blinkR * 100)}%`;

  // Atualiza status de distância ideal (~40-55cm) para evitar que pálpebras cubram a íris
  if (data.features?.eyeSpan) {
    if (data.features.eyeSpan > 0.34) {
      statusText.textContent = 'Afaste um pouco o celular (~45 cm) para melhorar a visão dos olhos.';
    } else if (data.features.eyeSpan < 0.11) {
      statusText.textContent = 'Aproxime um pouco o celular para melhorar o rastreamento.';
    } else if (engine.isCalibrated && engine.calAccuracyPct !== null) {
      statusText.textContent = `Calibrado (9 pts) • Precisão estimada: ${engine.calAccuracyPct}%`;
    }
  }

  // Se estiver calibrando, coleta amostras (ignorando frames enquanto pisca!)
  if (calibration.active) {
    calibration.collect(data.features, data.blinkAvg || 0);
    return;
  }

  if (!mouseSimEnabled) {
    telXy.textContent = `${Math.round(data.x)}, ${Math.round(data.y)}`;
    updateCursorAndHover(data.x, data.y);
  }

  // Atualiza estado visual de piscada dupla
  blinkPill.classList.remove('first-blink', 'triggered');
  cursorEl.classList.remove('first-blink');
  cursorBadge.textContent = '';

  if (data.blinkState === 'first_blink') {
    blinkPill.classList.add('first-blink');
    blinkStateText.textContent = '1ª piscada! Pisque de novo...';
    cursorEl.classList.add('first-blink');
    cursorBadge.textContent = '1/2';
  } else if (data.blinkState === 'triggered') {
    blinkPill.classList.add('triggered');
    blinkStateText.textContent = 'CLIQUE DISPARADO!';
    cursorBadge.textContent = 'CLIQUE!';
  } else {
    blinkStateText.textContent = 'Pronto';
  }

  if (data.blinkEvent === 'first_blink') {
    playTone(440, 0.05, 'sine', 0.08);
  } else if (data.blinkEvent === 'double_blink') {
    triggerEyeClick();
  }
}

// --- Calibração de 9 Pontos (Grade 3x3 com margem segura em pixels) ---
const CAL_GRID = [
  { gx: 0.5, gy: 0.5 },
  { gx: 0.0, gy: 0.0 },
  { gx: 0.5, gy: 0.0 },
  { gx: 1.0, gy: 0.0 },
  { gx: 1.0, gy: 0.5 },
  { gx: 1.0, gy: 1.0 },
  { gx: 0.5, gy: 1.0 },
  { gx: 0.0, gy: 1.0 },
  { gx: 0.0, gy: 0.5 }
];

function getSafeCalPointPx(gx, gy) {
  const vw = window.visualViewport?.width || window.innerWidth;
  const vh = window.visualViewport?.height || window.innerHeight;
  const padX = Math.max(46, Math.round(vw * 0.14));
  const padTop = Math.max(64, Math.round(vh * 0.14));
  const padBottom = Math.max(84, Math.round(vh * 0.18));

  const x = Math.round(padX + gx * Math.max(40, vw - padX * 2));
  const y = Math.round(padTop + gy * Math.max(40, vh - padTop - padBottom));

  return {
    x,
    y,
    tx: x / window.innerWidth,
    ty: y / window.innerHeight
  };
}

const calibration = {
  active: false,
  recenterOnly: false,
  step: 0,
  samples: [],
  buffer: [],
  currentPt: null,
  stepStartedAt: 0,

  start(recenterOnly = false) {
    this.active = true;
    this.recenterOnly = recenterOnly;
    this.step = 0;
    this.samples = [];
    this.buffer = [];
    if (!recenterOnly) {
      // Trava o recorte do Auto-Zoom na geometria exata da calibração!
      engine.lockRoiForCalibration();
    }
    const calTitle = document.getElementById('cal-title');
    const calDesc = document.getElementById('cal-desc');
    if (recenterOnly) {
      calTitle.innerHTML = 'Recentragem Rápida (1s)';
      calDesc.textContent = 'Olhe para o ponto central por 1 segundo para corrigir a nova posição da mão.';
    } else {
      calTitle.innerHTML = 'Calibração Rápida (<span id="cal-step-num">1</span>/9)';
      calDesc.textContent = 'Segure o celular (dica: use 🙃 180° com a câmera embaixo!) e acompanhe cada ponto.';
    }
    calOverlay.classList.remove('hidden');
    cursorEl.classList.add('hidden');
    this._showStep();
  },

  cancel() {
    this.active = false;
    calOverlay.classList.add('hidden');
  },

  _showStep() {
    const g = this.recenterOnly ? { gx: 0.5, gy: 0.5 } : CAL_GRID[this.step];
    const pt = getSafeCalPointPx(g.gx, g.gy);
    this.currentPt = pt;
    const stepSpan = document.getElementById('cal-step-num');
    if (stepSpan) stepSpan.textContent = this.step + 1;
    calTarget.style.left = `${pt.x}px`;
    calTarget.style.top = `${pt.y}px`;
    this.buffer = [];
    this.stepStartedAt = performance.now();
  },

  collect(features, blinkAvg = 0) {
    const elapsed = performance.now() - this.stepStartedAt;
    const waitMs = this.recenterOnly ? 380 : 550;
    const needed = this.recenterOnly ? 16 : 26;
    if (elapsed < waitMs || blinkAvg > 0.18) return;

    this.buffer.push({
      eyeX: features.eyeX,
      eyeY: features.eyeY,
      yaw: features.yaw,
      pitch: features.pitch
    });

    if (this.buffer.length >= needed) {
      this.commitStep();
    }
  },

  commitStep() {
    if (!this.active || this.buffer.length === 0 || !this.currentPt) return;
    // Mediana aparada (trimmed mean 25%): descarta extremos/micro-sacadas para calibrar muito mais firme
    const trimmedMean = (key) => {
      const vals = this.buffer.map((v) => v[key]).sort((a, b) => a - b);
      const cut = Math.floor(vals.length * 0.25);
      const core = vals.slice(cut, vals.length - cut);
      const arr = core.length > 0 ? core : vals;
      return arr.reduce((s, x) => s + x, 0) / arr.length;
    };
    const sample = {
      eyeX: trimmedMean('eyeX'),
      eyeY: trimmedMean('eyeY'),
      yaw: trimmedMean('yaw'),
      pitch: trimmedMean('pitch'),
      tx: this.currentPt.tx,
      ty: this.currentPt.ty
    };

    if (this.recenterOnly) {
      engine.recenterFromFeatures(sample);
      playTone(880, 0.12, 'sine', 0.15);
      this.active = false;
      calOverlay.classList.add('hidden');
      statusText.textContent = 'Mira recentrada para a posição atual da mão!';
      return;
    }

    this.samples.push(sample);
    playTone(540 + this.step * 45, 0.08, 'sine', 0.12);

    this.step++;
    if (this.step >= CAL_GRID.length) {
      const res = engine.calibrateFromSamples(this.samples);
      this.active = false;
      calOverlay.classList.add('hidden');
      btnRecenter.disabled = !res.ok;
      statusText.textContent = res.ok
        ? `Calibrado (9 pts) • Precisão estimada: ${res.accuracyPct}%`
        : 'Falha na calibração. Tente novamente mantendo boa luz.';
    } else {
      this._showStep();
    }
  }
};

window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && calibration.active) {
    e.preventDefault();
    calibration.commitStep();
  }
});

// --- Botões da Topbar ---
btnStart.addEventListener('click', async () => {
  if (engine.running) {
    engine.stop();
    btnStart.textContent = 'Iniciar Câmera';
    btnCalibrate.disabled = true;
    statusDot.classList.remove('online');
    statusText.textContent = 'Câmera parada.';
    cursorEl.classList.add('hidden');
    return;
  }

  btnStart.disabled = true;
  try {
    await engine.init((msg) => {
      statusText.textContent = msg;
    });
    statusDot.classList.add('online');
    btnStart.textContent = 'Parar Câmera';
    btnCalibrate.disabled = false;
  } catch (err) {
    console.error(err);
    statusText.textContent = `Erro ao acessar câmera: ${err.message}`;
  } finally {
    btnStart.disabled = false;
  }
});

btnCalibrate.addEventListener('click', () => calibration.start(false));
btnRecenter.addEventListener('click', () => {
  if (engine.isCalibrated) calibration.start(true);
});

let upsideDownMode = false;
async function toggleUpsideDown180() {
  upsideDownMode = !upsideDownMode;
  const mode = upsideDownMode ? 'reversePortrait' : 'portrait';
  if (EyeBrowser?.setOrientation) {
    await EyeBrowser.setOrientation({ mode });
  }
  btnFlip180.textContent = upsideDownMode ? '⬆️ Normal' : '🙃 180°';
  const fabFlip = document.getElementById('btn-fab-flip-180');
  if (fabFlip) {
    fabFlip.textContent = upsideDownMode ? '⬆️ Tela Normal' : '🙃 Câmera Embaixo (180°)';
  }
  statusText.textContent = upsideDownMode
    ? 'Modo 180° (Câmera Embaixo)! Calibre nesta posição para máxima visão dos olhos.'
    : 'Modo retrato normal restaurado.';
}
btnFlip180.addEventListener('click', toggleUpsideDown180);
btnCancelCal.addEventListener('click', () => calibration.cancel());
btnTogglePip.addEventListener('click', () => cameraPip.classList.toggle('minimized'));

// --- Controles do Laboratório ---
ctrlTrackMode.addEventListener('change', () => {
  engine.trackMode = ctrlTrackMode.value;
  engine.isCalibrated = false;
});

ctrlSmooth.addEventListener('input', () => {
  engine.smoothness = parseFloat(ctrlSmooth.value);
  valSmooth.textContent = engine.smoothness.toFixed(2);
});

ctrlBlinkThresh.addEventListener('input', () => {
  engine.blinkThreshold = parseFloat(ctrlBlinkThresh.value);
  valBlinkThresh.textContent = engine.blinkThreshold.toFixed(2);
});

ctrlBlinkWindow.addEventListener('input', () => {
  engine.blinkWindowMs = parseInt(ctrlBlinkWindow.value, 10);
  valBlinkWindow.textContent = `${engine.blinkWindowMs} ms`;
});

ctrlSnap.addEventListener('change', () => {
  snapEnabled = ctrlSnap.checked;
});

ctrlSound.addEventListener('change', () => {
  soundEnabled = ctrlSound.checked;
});

ctrlMouseSim.addEventListener('change', () => {
  mouseSimEnabled = ctrlMouseSim.checked;
  if (mouseSimEnabled) {
    statusText.textContent = 'Simulação ativa: mova o mouse e dê duplo-clique (ou tecla B) para testar.';
  }
});

window.addEventListener('mousemove', (e) => {
  if (!mouseSimEnabled) return;
  telXy.textContent = `${e.clientX}, ${e.clientY}`;
  updateCursorAndHover(e.clientX, e.clientY);
});

window.addEventListener('dblclick', () => {
  if (mouseSimEnabled) triggerEyeClick();
});

// --- MODO JOGO: CAÇA-ORBES OCULAR ---
const arenaEl = document.getElementById('game-arena');
const arenaHint = document.getElementById('arena-hint');
const btnGameToggle = document.getElementById('btn-game-toggle');
const gameScoreEl = document.getElementById('game-score');
const gameComboEl = document.getElementById('game-combo');
const gameHitsEl = document.getElementById('game-hits');

const game = {
  running: false,
  score: 0,
  combo: 1,
  hits: 0,
  orbs: [],
  rafId: null,
  spawnTimer: null,

  toggle() {
    if (this.running) this.stop();
    else this.start();
  },

  start() {
    this.running = true;
    this.score = 0;
    this.combo = 1;
    this.hits = 0;
    this.clearOrbs();
    arenaHint.classList.add('hidden');
    btnGameToggle.textContent = 'Parar Jogo';
    this.updateHud();

    // Cria 3 orbes iniciais
    this.spawnOrb('normal');
    this.spawnOrb('specter');
    this.spawnOrb('normal');

    this.spawnTimer = setInterval(() => {
      if (this.orbs.length < 4) {
        const roll = Math.random();
        const type = roll < 0.25 ? 'gold' : roll < 0.55 ? 'specter' : 'normal';
        this.spawnOrb(type);
      }
    }, 1800);

    this.lastTime = performance.now();
    this._tick();
  },

  stop() {
    this.running = false;
    clearInterval(this.spawnTimer);
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.clearOrbs();
    arenaHint.classList.remove('hidden');
    btnGameToggle.textContent = 'Iniciar Jogo';
  },

  clearOrbs() {
    this.orbs.forEach((o) => o.el.remove());
    this.orbs = [];
  },

  updateHud() {
    gameScoreEl.textContent = this.score;
    gameComboEl.textContent = `x${this.combo}`;
    gameHitsEl.textContent = this.hits;
  },

  spawnOrb(type) {
    const rect = arenaEl.getBoundingClientRect();
    const pad = 70;
    const x = pad + Math.random() * Math.max(100, rect.width - pad * 2);
    const y = pad + Math.random() * Math.max(100, rect.height - pad * 2);
    const speed = type === 'gold' ? 130 : type === 'specter' ? 115 : 65;
    const angle = Math.random() * Math.PI * 2;

    const el = document.createElement('button');
    el.className = `orb ${type}`;
    el.dataset.eyeTarget = '';
    el.innerHTML =
      type === 'gold' ? '★ +30' : type === 'specter' ? '👁️ +20' : '● +10';

    const orbObj = {
      type,
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      el,
      points: type === 'gold' ? 30 : type === 'specter' ? 20 : 10
    };

    el.addEventListener('click', () => this.captureOrb(orbObj));
    arenaEl.appendChild(el);
    this.orbs.push(orbObj);
  },

  captureOrb(orbObj) {
    const idx = this.orbs.indexOf(orbObj);
    if (idx === -1) return;
    this.orbs.splice(idx, 1);

    const gained = orbObj.points * this.combo;
    this.score += gained;
    this.hits++;
    this.combo = Math.min(5, this.combo + 1);
    this.updateHud();

    // Efeito visual de pontuação
    const pop = document.createElement('div');
    pop.className = 'orb-pop';
    pop.style.left = `${orbObj.x}px`;
    pop.style.top = `${orbObj.y}px`;
    pop.textContent = `+${gained}`;
    arenaEl.appendChild(pop);
    setTimeout(() => pop.remove(), 700);

    playTone(orbObj.type === 'gold' ? 980 : 660, 0.14, 'triangle', 0.16);
    orbObj.el.remove();
  },

  _tick() {
    if (!this.running) return;
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.lastTime) / 1000);
    this.lastTime = now;

    const w = arenaEl.clientWidth;
    const h = arenaEl.clientHeight;
    const pad = 54;

    for (const o of this.orbs) {
      // MECÂNICA INOVADORA: Orbe Espectro congela quando o jogador olha para ele!
      const isLookedAt = o.el.classList.contains('eye-hover');
      if (o.type === 'specter' && isLookedAt) {
        o.el.classList.add('frozen');
      } else {
        o.el.classList.remove('frozen');
        o.x += o.vx * dt;
        o.y += o.vy * dt;

        if (o.x < pad) { o.x = pad; o.vx *= -1; }
        if (o.x > w - pad) { o.x = w - pad; o.vx *= -1; }
        if (o.y < pad) { o.y = pad; o.vy *= -1; }
        if (o.y > h - pad) { o.y = h - pad; o.vy *= -1; }
      }

      o.el.style.left = `${o.x}px`;
      o.el.style.top = `${o.y}px`;
    }

    this.rafId = requestAnimationFrame(() => this._tick());
  }
};

btnGameToggle.addEventListener('click', () => game.toggle());

// --- SISTEMA DE ATUALIZAÇÃO IN-APP (GITHUB RELEASES / BPS) ---
const UPDATE_API_URL =
  'https://api.github.com/repos/Lucov2016/ocular-lab/releases/tags/bps-latest';

const updateModal = document.getElementById('update-modal');
const updCurVer = document.getElementById('upd-cur-ver');
const updNewVer = document.getElementById('upd-new-ver');
const updNotes = document.getElementById('upd-notes');
const btnUpdateLater = document.getElementById('btn-update-later');
const btnUpdateInstall = document.getElementById('btn-update-install');
const btnCheckUpdate = document.getElementById('btn-check-update');
const appVersionLabel = document.getElementById('app-version-label');

let localBuildInfo = { build: 0, version: '1.0.0-dev' };

async function loadLocalBuildInfo() {
  try {
    const r = await fetch('./build-info.json', { cache: 'no-store' });
    if (r.ok) {
      localBuildInfo = await r.json();
    }
  } catch {
    // Fallback padrão
  }
  appVersionLabel.textContent = `Versão: v${localBuildInfo.version} (build #${localBuildInfo.build})`;
}

function parseReleaseMeta(body) {
  if (!body) return null;
  const match = body.match(/```json\s*([\s\S]*?)```/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

async function checkForAppUpdate(manual = false) {
  try {
    if (manual) {
      btnCheckUpdate.disabled = true;
      btnCheckUpdate.textContent = 'Verificando...';
    }

    const res = await fetch(`${UPDATE_API_URL}?t=${Date.now()}`, {
      headers: { Accept: 'application/vnd.github+json' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const release = await res.json();

    const meta = parseReleaseMeta(release.body);
    const apkAsset = (release.assets || []).find((a) => a.name.endsWith('.apk'));
    if (!meta || !apkAsset) {
      if (manual) appVersionLabel.textContent = `v${localBuildInfo.version} — Nenhuma atualização publicada ainda.`;
      return;
    }

    const remoteBuild = Number(meta.build || 0);
    const currentBuild = Number(localBuildInfo.build || 0);

    if (remoteBuild > currentBuild) {
      updCurVer.textContent = `v${localBuildInfo.version} (#${currentBuild})`;
      updNewVer.textContent = `v${meta.version} (#${remoteBuild})`;
      updNotes.textContent = meta.notes || 'Nova compilação pronta para instalar.';
      btnUpdateInstall.href = apkAsset.browser_download_url;
      updateModal.classList.remove('hidden');
    } else if (manual) {
      appVersionLabel.textContent = `v${localBuildInfo.version} (#${currentBuild}) — Você já está na última versão!`;
    }
  } catch (err) {
    if (manual) {
      appVersionLabel.textContent = `Erro ao checar atualização: ${err.message}`;
    }
  } finally {
    if (manual) {
      btnCheckUpdate.disabled = false;
      btnCheckUpdate.textContent = 'Verificar atualização';
    }
  }
}

btnUpdateLater.addEventListener('click', () => {
  updateModal.classList.add('hidden');
});

btnCheckUpdate.addEventListener('click', () => checkForAppUpdate(true));

// Carrega versão local e checa automaticamente ao abrir o app
loadLocalBuildInfo().then(() => {
  // Evita abrir modal em dev local (build 0), mas ativa em todos os APKs compilados (build >= 1)
  if (Number(localBuildInfo.build || 0) > 0) {
    setTimeout(() => checkForAppUpdate(false), 1800);
  }
});

// --- APARÊNCIA DA MIRA (DISCRETA / TAMANHO / OPACIDADE / INVISÍVEL) ---
const ctrlCursorSize = document.getElementById('ctrl-cursor-size');
const ctrlCursorOpacity = document.getElementById('ctrl-cursor-opacity');
const ctrlCursorDiscreet = document.getElementById('ctrl-cursor-discreet');
const ctrlCursorHidden = document.getElementById('ctrl-cursor-hidden');
const valCursorSize = document.getElementById('val-cursor-size');
const valCursorOpacity = document.getElementById('val-cursor-opacity');

const fabCursorSize = document.getElementById('fab-cursor-size');
const fabCursorOpacity = document.getElementById('fab-cursor-opacity');
const fabCursorHidden = document.getElementById('fab-cursor-hidden');
const fabValSize = document.getElementById('fab-val-size');
const fabValOpacity = document.getElementById('fab-val-opacity');

function applyCursorAppearance() {
  const half = cursorConfig.size / 2;
  cursorEl.style.width = `${cursorConfig.size}px`;
  cursorEl.style.height = `${cursorConfig.size}px`;
  cursorEl.style.marginLeft = `${-half}px`;
  cursorEl.style.marginTop = `${-half}px`;
  cursorEl.style.opacity = cursorConfig.hidden ? '0' : String(cursorConfig.opacity);
  cursorEl.classList.toggle('discreet', cursorConfig.discreet);
  cursorEl.classList.toggle('invisible-mode', cursorConfig.hidden);

  // Sincroniza sliders da aba Ajustes e do Painel Flutuante
  ctrlCursorSize.value = fabCursorSize.value = cursorConfig.size;
  valCursorSize.textContent = fabValSize.textContent = `${cursorConfig.size} px`;

  const opPct = Math.round(cursorConfig.opacity * 100);
  ctrlCursorOpacity.value = fabCursorOpacity.value = opPct;
  valCursorOpacity.textContent = fabValOpacity.textContent = `${opPct}%`;

  ctrlCursorDiscreet.checked = cursorConfig.discreet;
  ctrlCursorHidden.checked = fabCursorHidden.checked = cursorConfig.hidden;
}

[ctrlCursorSize, fabCursorSize].forEach((el) =>
  el.addEventListener('input', () => {
    cursorConfig.size = parseInt(el.value, 10);
    applyCursorAppearance();
  })
);

[ctrlCursorOpacity, fabCursorOpacity].forEach((el) =>
  el.addEventListener('input', () => {
    cursorConfig.opacity = parseInt(el.value, 10) / 100;
    applyCursorAppearance();
  })
);

ctrlCursorDiscreet.addEventListener('change', () => {
  cursorConfig.discreet = ctrlCursorDiscreet.checked;
  applyCursorAppearance();
});

[ctrlCursorHidden, fabCursorHidden].forEach((el) =>
  el.addEventListener('change', () => {
    cursorConfig.hidden = el.checked;
    applyCursorAppearance();
  })
);

applyCursorAppearance();

// --- ENQUADRAMENTO / AUTO-ZOOM & CROP REGIONAL DA CÂMERA ---
const ctrlAutoZoom = document.getElementById('ctrl-auto-zoom');
const ctrlCropZoom = document.getElementById('ctrl-crop-zoom');
const ctrlCropY = document.getElementById('ctrl-crop-y');
const ctrlCropX = document.getElementById('ctrl-crop-x');
const valCropZoom = document.getElementById('val-crop-zoom');
const valCropY = document.getElementById('val-crop-y');
const valCropX = document.getElementById('val-crop-x');

function applyCropControls() {
  const autoOn = ctrlAutoZoom.checked;
  const z = parseFloat(ctrlCropZoom.value);
  const y = parseInt(ctrlCropY.value, 10);
  const x = parseInt(ctrlCropX.value, 10);
  engine.autoFollowZoom = autoOn;
  engine.cropZoom = z;
  engine.cropY = y / 100;
  engine.cropX = x / 100;
  ctrlCropZoom.disabled = autoOn;
  ctrlCropY.disabled = autoOn;
  ctrlCropX.disabled = autoOn;
  valCropZoom.textContent = autoOn
    ? 'Automático'
    : z <= 1.02
      ? '1.0× (Sensor inteiro)'
      : `${z.toFixed(1)}×`;
  valCropY.textContent = `${y}%`;
  valCropX.textContent = `${x}%`;
}

[ctrlAutoZoom, ctrlCropZoom, ctrlCropY, ctrlCropX].forEach((el) =>
  el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', applyCropControls)
);
applyCropControls();

// --- MODO NAVEGADOR LIVRE + BOTÃO FLUTUANTE (FAB) + GESTOS DE MÃO ---
const browserHomeUrl = document.getElementById('browser-home-url');
const btnBrowserOpen = document.getElementById('btn-browser-open');
const browserFab = document.getElementById('browser-fab');
const browserDrawer = document.getElementById('browser-drawer');
const gestureToast = document.getElementById('gesture-toast');

const btnDrawerClose = document.getElementById('btn-drawer-close');
const drawerUrlInput = document.getElementById('drawer-url-input');
const btnDrawerGo = document.getElementById('btn-drawer-go');
const btnNavBack = document.getElementById('btn-nav-back');
const btnNavFwd = document.getElementById('btn-nav-fwd');
const btnNavReload = document.getElementById('btn-nav-reload');
const btnNavExit = document.getElementById('btn-nav-exit');

const btnFabToggleEye = document.getElementById('btn-fab-toggle-eye');
const btnFabToggleHand = document.getElementById('btn-fab-toggle-hand');
const btnFabWatchMode = document.getElementById('btn-fab-watch-mode');
const btnFabRecenter = document.getElementById('btn-fab-recenter');
const btnFabFlip180 = document.getElementById('btn-fab-flip-180');
const btnFabCalibrate = document.getElementById('btn-fab-calibrate');

function syncBrowserPassthrough() {
  if (!EyeBrowser || !browserOpen) return;
  if (drawerOpen || calibration.active) {
    EyeBrowser.setPassthrough({ enabled: false, left: 0, top: 0, right: 0, bottom: 0 });
  } else {
    const r = browserFab.getBoundingClientRect();
    EyeBrowser.setPassthrough({
      enabled: true,
      left: r.left - 8,
      top: r.top - 8,
      right: r.right + 8,
      bottom: r.bottom + 8
    });
  }
}

async function openBrowserUrl(url) {
  const targetUrl = (url || '').trim() || 'https://www.google.com';
  if (!EyeBrowser) {
    // Fallback quando aberto no navegador do PC
    window.open(
      targetUrl.startsWith('http') ? targetUrl : `https://www.google.com/search?q=${encodeURIComponent(targetUrl)}`,
      '_blank'
    );
    return;
  }

  browserOpen = true;
  drawerOpen = false;
  document.documentElement.classList.add('browser-active');
  document.body.classList.add('browser-active');
  browserFab.classList.remove('hidden');
  browserDrawer.classList.add('hidden');
  drawerUrlInput.value = targetUrl;

  const res = await EyeBrowser.open({ url: targetUrl });
  if (res?.url) drawerUrlInput.value = res.url;
  setTimeout(syncBrowserPassthrough, 120);
}

async function closeBrowserMode() {
  browserOpen = false;
  drawerOpen = false;
  document.documentElement.classList.remove('browser-active');
  document.body.classList.remove('browser-active');
  browserFab.classList.add('hidden');
  browserDrawer.classList.add('hidden');
  gestureToast.classList.add('hidden');
  if (EyeBrowser) {
    await EyeBrowser.close();
  }
}

function setDrawerVisible(visible) {
  drawerOpen = visible;
  browserDrawer.classList.toggle('hidden', !visible);
  btnFabToggleEye.textContent = engine.running ? 'Controle Ocular: ON' : 'Controle Ocular: OFF';
  btnFabToggleHand.textContent = handEngine.enabled ? 'Gestos de Mão: ON' : 'Gestos de Mão: OFF';
  btnFabWatchMode.textContent = watchOnlyMode ? 'Só Assistir: ON' : 'Só Assistir: OFF';
  syncBrowserPassthrough();
}

btnBrowserOpen.addEventListener('click', () => openBrowserUrl(browserHomeUrl.value));
browserHomeUrl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') openBrowserUrl(browserHomeUrl.value);
});

document.querySelectorAll('[data-open-url]').forEach((btn) => {
  btn.addEventListener('click', () => openBrowserUrl(btn.dataset.openUrl));
});

browserFab.addEventListener('click', () => setDrawerVisible(!drawerOpen));
btnDrawerClose.addEventListener('click', () => setDrawerVisible(false));

btnDrawerGo.addEventListener('click', async () => {
  if (EyeBrowser && drawerUrlInput.value.trim()) {
    await EyeBrowser.loadUrl({ url: drawerUrlInput.value.trim() });
    setDrawerVisible(false);
  }
});

drawerUrlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnDrawerGo.click();
});

btnNavBack.addEventListener('click', () => EyeBrowser?.goBack());
btnNavFwd.addEventListener('click', () => EyeBrowser?.goForward());
btnNavReload.addEventListener('click', () => {
  EyeBrowser?.reload();
  setDrawerVisible(false);
});
btnNavExit.addEventListener('click', () => closeBrowserMode());

btnFabToggleEye.addEventListener('click', async () => {
  await btnStart.click();
  setTimeout(() => {
    browserFab.classList.toggle('paused', !engine.running);
    btnFabToggleEye.textContent = engine.running ? 'Controle Ocular: ON' : 'Controle Ocular: OFF';
  }, 300);
});

btnFabToggleHand.addEventListener('click', async () => {
  if (!engine.running) {
    statusText.textContent = 'Inicie o Controle Ocular primeiro para usar Gestos de Mão.';
    btnFabToggleHand.textContent = 'Ligue o Controle Ocular primeiro';
    return;
  }
  if (handEngine.enabled) {
    handEngine.disable();
    btnFabToggleHand.textContent = 'Gestos de Mão: OFF';
  } else {
    btnFabToggleHand.textContent = 'Carregando IA de mão...';
    await handEngine.enable();
    btnFabToggleHand.textContent = 'Gestos de Mão: ON';
  }
});

btnFabWatchMode.addEventListener('click', () => {
  watchOnlyMode = !watchOnlyMode;
  btnFabWatchMode.textContent = watchOnlyMode ? 'Só Assistir: ON' : 'Só Assistir: OFF';
});

btnFabCalibrate.addEventListener('click', () => {
  setDrawerVisible(false);
  if (engine.running) {
    calibration.start(false);
    syncBrowserPassthrough();
  }
});

btnFabRecenter.addEventListener('click', () => {
  setDrawerVisible(false);
  if (engine.running && engine.isCalibrated) {
    calibration.start(true);
    syncBrowserPassthrough();
  }
});

btnFabFlip180.addEventListener('click', async () => {
  await toggleUpsideDown180();
  setTimeout(syncBrowserPassthrough, 250);
});

if (EyeBrowser) {
  EyeBrowser.addListener('pageChanged', (info) => {
    if (info?.url) drawerUrlInput.value = info.url;
  });
}

// Re-sincroniza passthrough quando a calibração termina
const origCalCancel = calibration.cancel.bind(calibration);
calibration.cancel = () => {
  origCalCancel();
  syncBrowserPassthrough();
};
const origCalCommit = calibration.commitStep.bind(calibration);
calibration.commitStep = () => {
  origCalCommit();
  if (!calibration.active) syncBrowserPassthrough();
};

// Handler de Gestos de Mão (1 dedo = scroll aéreo, pinça = zoom)
function handleHandGesture(g) {
  if (g.type === 'scroll') {
    gestureToast.textContent = '☝️ Rolando página no ar';
    gestureToast.classList.remove('hidden');
    if (g.scrollDelta !== 0) {
      if (browserOpen && EyeBrowser) {
        EyeBrowser.scrollBy({ dx: 0, dy: g.scrollDelta });
      } else {
        window.scrollBy({ top: g.scrollDelta, behavior: 'instant' });
      }
    }
  } else if (g.type === 'pinch') {
    gestureToast.textContent = '🤏 Zoom (Pinça)';
    gestureToast.classList.remove('hidden');
    if (g.zoomDelta !== 0 && browserOpen && EyeBrowser) {
      EyeBrowser.adjustZoom({ delta: g.zoomDelta });
    }
  } else {
    gestureToast.classList.add('hidden');
  }
}
