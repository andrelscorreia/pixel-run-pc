import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { RetroAudio } from './audio.js';
import { createBallTexture, createContactShadowTexture } from './textures.js';
import { buildStadium, PITCH } from './stadium.js';
import { createCartoonPlayer, createGoalkeeper, animateCartoonPlayer } from './player3d.js';
import {
  BALL_RADIUS,
  stepBallPhysics,
  stepPlayerPhysics,
  resolvePlayerCollisions,
} from './physics.js';
import { computeBotInput, computeGoalkeeperInput, KEEPER_PROFILES } from './bots.js';
import { ParticleSystem } from './particles.js';

const PEER_PREFIX = 'futeplay2v2-';
const isPreviewMode = new URLSearchParams(window.location.search).get('preview') === '1';

// Guard de WebGL por software (SwiftShader/llvmpipe)
const isSoftwareGl = (() => {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
})();

// DOM Refs
const mountEl = document.getElementById('canvas-mount');
const lobbyOverlay = document.getElementById('lobby-overlay');
const fulltimeOverlay = document.getElementById('fulltime-overlay');
const scoreboardEl = document.getElementById('scoreboard');
const matchDockEl = document.getElementById('match-dock');
const goalBannerEl = document.getElementById('goal-banner');
const goalSubEl = document.getElementById('goal-sub');
const scoreBlueEl = document.getElementById('score-blue');
const scoreRedEl = document.getElementById('score-red');
const matchClockEl = document.getElementById('match-clock');
const roomCodeDisplay = document.getElementById('room-code-display');
const miniCodeEl = document.getElementById('mini-code');
const peerStatusText = document.getElementById('peer-status-text');
const qrContainer = document.getElementById('qrcode-container');
const openControllerLink = document.getElementById('open-controller-link');
const copyLinkBtn = document.getElementById('copy-link-btn');
const startMatchBtn = document.getElementById('start-match-btn');
const rematchBtn = document.getElementById('rematch-btn');
const backLobbyBtn = document.getElementById('back-lobby-btn');
const toggleCamBtn = document.getElementById('toggle-cam-btn');
const keeperDiffBtn = document.getElementById('keeper-diff-btn');
const qualityBtn = document.getElementById('quality-btn');
const muteBtn = document.getElementById('mute-btn');
const pauseBtn = document.getElementById('pause-btn');
const lobbyBtn = document.getElementById('lobby-btn');

// Áudio retrô
const audio = new RetroAudio();
window.addEventListener('pointerdown', () => audio.unlock(), { once: true });
window.addEventListener('keydown', () => audio.unlock(), { once: true });

// Cena Three.js
const scene = new THREE.Scene();
const SCENE_BG_COLOR = new THREE.Color(0x091224);
const SCENE_FOG = new THREE.FogExp2(0x091224, 0.0082);
scene.background = SCENE_BG_COLOR;
scene.fog = SCENE_FOG;

const camera = new THREE.PerspectiveCamera(46, window.innerWidth / window.innerHeight, 0.5, 220);
camera.position.set(0, 16.5, 23.5);
camera.lookAt(0, 0.5, 0);

function computeTargetPixelRatio(tier) {
  if (isSoftwareGl) return 1;
  const dpr = window.devicePixelRatio || 1;
  if (tier === 'ultra') {
    // TVs antigas/sem GPU: limita resolução interna a no máximo ~768px de largura
    return Math.min(0.62, 768 / Math.max(window.innerWidth, 768));
  }
  if (tier === 'light') {
    // Em TVs 1080p/4K reduz bastante o fill-rate mantendo nitidez da HUD HTML
    return Math.min(0.85, 1180 / Math.max(window.innerWidth, 1180));
  }
  return window.innerWidth >= 1600 ? 1.0 : Math.min(dpr, 1.35);
}

const renderer = new THREE.WebGLRenderer({
  antialias: !isSoftwareGl && window.innerWidth < 1920,
  powerPreference: 'high-performance',
});
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(computeTargetPixelRatio('normal'));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.shadowMap.enabled = !isSoftwareGl;
renderer.shadowMap.type = THREE.PCFShadowMap;
mountEl.appendChild(renderer.domElement);

// Environment Map Procedural (RoomEnvironment)
const pmremGenerator = new THREE.PMREMGenerator(renderer);
const envTexture = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
scene.environment = envTexture;
pmremGenerator.dispose();

// Iluminação de estádio (Key Light quente com sombras + HemisphereLight fria + Rim Light)
const hemiLight = new THREE.HemisphereLight(0x93c5fd, 0x14532d, 0.85);
scene.add(hemiLight);

const keyLight = new THREE.DirectionalLight(0xfff5e0, 2.2);
keyLight.position.set(14, 28, 16);
keyLight.castShadow = !isSoftwareGl;
keyLight.shadow.mapSize.set(1024, 1024);
keyLight.shadow.camera.near = 4;
keyLight.shadow.camera.far = 75;
keyLight.shadow.camera.left = -28;
keyLight.shadow.camera.right = 28;
keyLight.shadow.camera.top = 22;
keyLight.shadow.camera.bottom = -22;
keyLight.shadow.bias = -0.0006;
keyLight.shadow.normalBias = 0.02;
scene.add(keyLight);

const rimLight = new THREE.DirectionalLight(0x60a5fa, 0.65);
rimLight.position.set(-18, 14, -20);
scene.add(rimLight);

// Estádio, Partículas e Bola
const stadium = buildStadium(scene, renderer);
const particles = new ParticleSystem(scene);
const maxAniso = renderer.capabilities.getMaxAnisotropy();
const shadowTex = createContactShadowTexture();

// Bola 3D + Sombra de contato
const ballTex = createBallTexture(maxAniso);
const ballMesh = new THREE.Mesh(
  new THREE.SphereGeometry(BALL_RADIUS, 24, 20),
  new THREE.MeshStandardMaterial({ map: ballTex, roughness: 0.35, metalness: 0.05 })
);
ballMesh.castShadow = true;
scene.add(ballMesh);

const ballShadow = new THREE.Mesh(
  new THREE.PlaneGeometry(0.95, 0.95),
  new THREE.MeshBasicMaterial({
    map: shadowTex,
    transparent: true,
    depthWrite: false,
    opacity: 0.6,
  })
);
ballShadow.rotation.x = -Math.PI / 2;
ballShadow.position.y = 0.024;
scene.add(ballShadow);

const ball = {
  x: 0,
  y: BALL_RADIUS,
  z: 0,
  vx: 0,
  vy: 0,
  vz: 0,
  spinY: 0,
  goalScored: false,
  lastTouchedBy: null,
  carrier: null,
  stealLockTimer: 0,
  mesh: ballMesh,
};

// Jogadores (4 slots: 0=J1 Azul, 1=J2 Azul, 2=J3 Vermelho, 3=J4 Vermelho)
const KICKOFF_POSITIONS = [
  { x: -5.5, z: -3.2, facing: Math.PI / 2 },
  { x: -10.5, z: 3.2, facing: Math.PI / 2 },
  { x: 5.5, z: 3.2, facing: -Math.PI / 2 },
  { x: 10.5, z: -3.2, facing: -Math.PI / 2 },
];

const KICKOFF_POSITIONS_1V1 = {
  0: { x: -5.5, z: 0, facing: Math.PI / 2 },
  2: { x: 5.5, z: 0, facing: -Math.PI / 2 },
};

const players = [0, 1, 2, 3].map((slotIndex) => {
  const model = createCartoonPlayer(slotIndex, shadowTex, maxAniso);
  scene.add(model.root);
  const start = KICKOFF_POSITIONS[slotIndex];
  return {
    slotIndex,
    team: model.team,
    label: model.label,
    model,
    x: start.x,
    y: 0,
    z: start.z,
    vx: 0,
    vy: 0,
    vz: 0,
    facing: start.facing,
    state: 'normal',
    stateTimer: 0,
    ragdollGroundTimer: 0,
    ragRotX: 0,
    ragRotY: 0,
    ragRotZ: 0,
    ragVelX: 0,
    ragVelY: 0,
    ragVelZ: 0,
    kickAnim: 0,
    kickIgnoreBallTimer: 0,
    tackleCooldown: 0,
    fintaCooldown: 0,
    fintaTimer: 0,
    invulnTimer: 0,
    walkPhase: slotIndex * 1.1,
    isBot: true,
    isKeeper: false,
    diveCooldown: 0,
    diveDir: 0,
  };
});

// Goleiros automáticos (1 para cada gol)
const KEEPER_POSITIONS = [
  { team: 'blue', slotIndex: 4, x: -(PITCH.halfLength - 1.15), z: 0, facing: Math.PI / 2 },
  { team: 'red', slotIndex: 5, x: PITCH.halfLength - 1.15, z: 0, facing: -Math.PI / 2 },
];

const goalkeepers = KEEPER_POSITIONS.map((kp) => {
  const model = createGoalkeeper(kp.team, kp.slotIndex, shadowTex, maxAniso);
  scene.add(model.root);
  return {
    slotIndex: kp.slotIndex,
    team: kp.team,
    label: model.label,
    model,
    x: kp.x,
    y: 0,
    z: kp.z,
    vx: 0,
    vy: 0,
    vz: 0,
    facing: kp.facing,
    state: 'normal',
    stateTimer: 0,
    ragdollGroundTimer: 0,
    ragRotX: 0,
    ragRotY: 0,
    ragRotZ: 0,
    ragVelX: 0,
    ragVelY: 0,
    ragVelZ: 0,
    kickAnim: 0,
    kickIgnoreBallTimer: 0,
    tackleCooldown: 0,
    fintaCooldown: 0,
    fintaTimer: 0,
    invulnTimer: 0,
    walkPhase: 0,
    isBot: true,
    isKeeper: true,
    diveCooldown: 0,
    diveDir: 0,
  };
});

const allActors = [...players, ...goalkeepers];

// Estado da Partida e Controles
const state = {
  phase: 'lobby', // 'lobby' | 'playing' | 'paused' | 'goal' | 'fulltime'
  matchMode: '2v2', // '1v1' | '2v2'
  matchDurationSec: 180,
  timeLeft: 180,
  scoreBlue: 0,
  scoreRed: 0,
  goalTimer: 0,
  camShake: 0,
  camPreset: 'fifa', // 'fifa' | 'wide'
  keeperDifficulty: 'medium', // 'off' | 'easy' | 'medium' | 'hard'
  qualityMode: 'auto', // 'auto' | 'normal' | 'light' | 'ultra'
  activeTier: 'normal', // 'normal' | 'light' | 'ultra'
  stats: {
    blue: { shots: 0, tackles: 0 },
    red: { shots: 0, tackles: 0 },
  },
};

function getActiveSlotIndices() {
  return state.matchMode === '1v1' ? [0, 2] : [0, 1, 2, 3];
}

function getActivePlayers() {
  return state.matchMode === '1v1' ? [players[0], players[2]] : players;
}

// Conexões PeerJS (por slot 0..3)
const connectedPeers = [null, null, null, null];
const remoteInputs = [
  createEmptyInput(),
  createEmptyInput(),
  createEmptyInput(),
  createEmptyInput(),
];
const keyboardState = {
  up: false,
  down: false,
  left: false,
  right: false,
  shoot: false,
  pass: false,
  tackle: false,
  finta: false,
};

function createEmptyInput() {
  return {
    dx: 0,
    dz: 0,
    shoot: false,
    pass: false,
    tackle: false,
    finta: false,
    _prevShoot: false,
    _prevPass: false,
    _prevTackle: false,
    _prevFinta: false,
  };
}

// ---------- PeerJS + QR Code ----------
let hostPeer = null;
let currentRoomCode = '';
let qrInstance = null;

function generateRoomCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

function updateQrAndRoomUI(code) {
  currentRoomCode = code;
  roomCodeDisplay.textContent = code.split('').join(' ');
  miniCodeEl.textContent = code;

  const controllerUrl = new URL(`controle.html?sala=${code}`, window.location.href).href;
  openControllerLink.href = controllerUrl;

  qrContainer.innerHTML = '';
  if (typeof window.QRCode !== 'undefined') {
    qrInstance = new window.QRCode(qrContainer, {
      text: controllerUrl,
      width: 204,
      height: 204,
      colorDark: '#091224',
      colorLight: '#ffffff',
      correctLevel: window.QRCode.CorrectLevel.M,
    });
  }
}

function updateSlotUI(slotIdx) {
  const card = document.getElementById(`slot-${slotIdx}`);
  if (!card) return;
  const statusEl = card.querySelector('.slot-status');
  const subEl = card.querySelector('.slot-sub');
  const disabledIn1v1 = state.matchMode === '1v1' && (slotIdx === 1 || slotIdx === 3);
  const isConnected = Boolean(connectedPeers[slotIdx]);

  card.classList.toggle('slot-disabled', disabledIn1v1);
  if (disabledIn1v1) {
    card.classList.remove('connected');
    statusEl.textContent = 'Inativo (1x1)';
    subEl.textContent = 'Desativado no modo 1 contra 1';
    players[slotIdx].isBot = true;
    return;
  }

  if (isConnected) {
    card.classList.add('connected');
    statusEl.textContent = 'Conectado!';
    subEl.textContent = 'Controle SNES no celular ativo';
  } else {
    card.classList.remove('connected');
    statusEl.textContent = 'Aguardando...';
    subEl.textContent = 'Vaga livre (ou Bot inteligente)';
  }
  players[slotIdx].isBot = !isConnected;
}

function initPeerHost() {
  if (typeof window.Peer === 'undefined') {
    peerStatusText.textContent = 'PeerJS indisponível (modo teclado/bot)';
    return;
  }

  const code = generateRoomCode();
  updateQrAndRoomUI(code);
  peerStatusText.textContent = 'Conectando servidor PeerJS...';

  const peer = new window.Peer(`${PEER_PREFIX}${code}`, {
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ],
    },
  });
  hostPeer = peer;

  peer.on('open', () => {
    peerStatusText.textContent = `Sala ${code} pronta para celulares`;
  });

  peer.on('error', (err) => {
    if (err && err.type === 'unavailable-id') {
      peer.destroy();
      initPeerHost();
    } else {
      peerStatusText.textContent = `Sala ${code} (local / reconectando)`;
    }
  });

  peer.on('connection', (conn) => {
    const allowedSlots = getActiveSlotIndices();
    const assignedSlot = allowedSlots.find((s) => connectedPeers[s] === null) ?? -1;
    if (assignedSlot === -1) {
      const maxCount = allowedSlots.length;
      conn.on('open', () => {
        conn.send({
          type: 'full',
          message: `Sala cheia (${maxCount}/${maxCount} jogadores conectados no modo ${state.matchMode === '1v1' ? '1x1' : '2v2'})!`,
        });
        setTimeout(() => conn.close(), 300);
      });
      return;
    }

    connectedPeers[assignedSlot] = conn;
    remoteInputs[assignedSlot] = createEmptyInput();
    updateSlotUI(assignedSlot);

    const sendAssignment = (slot) => {
      const teamLabel = slot < 2 ? 'Time Azul' : 'Time Vermelho';
      conn.send({
        type: 'assigned',
        slot,
        number: slot + 1,
        team: slot < 2 ? 'blue' : 'red',
        teamLabel,
        label: `J${slot + 1}`,
      });
    };

    conn.on('open', () => {
      sendAssignment(assignedSlot);
    });

    conn.on('data', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      // Localiza o slot atual desta conexão (pode ter trocado via botão X)
      const currentSlot = connectedPeers.indexOf(conn);
      if (currentSlot === -1) return;

      if (msg.type === 'input') {
        const inp = remoteInputs[currentSlot];
        inp.dx = Number(msg.dx) || 0;
        inp.dz = Number(msg.dy) || 0;

        // Disparo por borda de subida nos botões de ação
        const aDown = Boolean(msg.a);
        const bDown = Boolean(msg.b);
        const yDown = Boolean(msg.y);
        const xDown = Boolean(msg.x);

        if (aDown && !inp._prevShoot) inp.shoot = true;
        if (bDown && !inp._prevPass) inp.pass = true;
        if (yDown && !inp._prevTackle) inp.tackle = true;
        if (xDown && !inp._prevFinta) inp.finta = true;

        inp._prevShoot = aDown;
        inp._prevPass = bDown;
        inp._prevTackle = yDown;
        inp._prevFinta = xDown;
      } else if (msg.type === 'meta') {
        if (msg.action === 'start') {
          if (state.phase === 'lobby') startMatch();
          else if (state.phase === 'playing') togglePause();
          else if (state.phase === 'paused') togglePause();
          else if (state.phase === 'fulltime') startMatch();
        } else if (msg.action === 'select') {
          toggleCameraPreset();
        }
      }
    });

    conn.on('close', () => {
      const idx = connectedPeers.indexOf(conn);
      if (idx !== -1) {
        connectedPeers[idx] = null;
        remoteInputs[idx] = createEmptyInput();
        updateSlotUI(idx);
      }
    });
  });
}

// Troca de jogador com Bot do mesmo time (Botão X longe da bola)
function handleSwapSlot(player) {
  if (state.matchMode === '1v1') return false;
  const mate = players.find((p) => p.team === player.team && p.slotIndex !== player.slotIndex);
  if (!mate || !mate.isBot) return false;

  const mySlot = player.slotIndex;
  const mateSlot = mate.slotIndex;
  const conn = connectedPeers[mySlot];
  if (!conn) return false;

  connectedPeers[mySlot] = null;
  connectedPeers[mateSlot] = conn;
  remoteInputs[mateSlot] = remoteInputs[mySlot];
  remoteInputs[mySlot] = createEmptyInput();

  updateSlotUI(mySlot);
  updateSlotUI(mateSlot);

  conn.send({
    type: 'assigned',
    slot: mateSlot,
    number: mateSlot + 1,
    team: mateSlot < 2 ? 'blue' : 'red',
    teamLabel: mateSlot < 2 ? 'Time Azul' : 'Time Vermelho',
    label: `J${mateSlot + 1}`,
  });
  return true;
}

// ---------- Teclado no PC (para J1 se vaga 0 livre) ----------
window.addEventListener('keydown', (e) => {
  if (e.repeat) return;
  if (e.key === 'Enter' && (state.phase === 'lobby' || state.phase === 'fulltime')) {
    startMatch();
    return;
  }
  const k = e.key.toLowerCase();
  if (k === 'w' || e.key === 'ArrowUp') keyboardState.up = true;
  if (k === 's' || e.key === 'ArrowDown') keyboardState.down = true;
  if (k === 'a' || e.key === 'ArrowLeft') keyboardState.left = true;
  if (k === 'd' || e.key === 'ArrowRight') keyboardState.right = true;
  if (e.key === ' ' || k === 'j') keyboardState.shoot = true;
  if (k === 'k') keyboardState.pass = true;
  if (k === 'l') keyboardState.tackle = true;
  if (k === 'u' || k === 'shift') keyboardState.finta = true;
});

window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  if (k === 'w' || e.key === 'ArrowUp') keyboardState.up = false;
  if (k === 's' || e.key === 'ArrowDown') keyboardState.down = false;
  if (k === 'a' || e.key === 'ArrowLeft') keyboardState.left = false;
  if (k === 'd' || e.key === 'ArrowRight') keyboardState.right = false;
});

// ---------- Controle de Fluxo da Partida ----------
function resetPositionsForKickoff() {
  ball.x = 0;
  ball.y = BALL_RADIUS + 1.2;
  ball.z = 0;
  ball.vx = 0;
  ball.vy = 0;
  ball.vz = 0;
  ball.spinY = 0;
  ball.goalScored = false;
  ball.lastTouchedBy = null;
  ball.carrier = null;
  ball.stealLockTimer = 0;

  allActors.forEach((p, idx) => {
    const start = p.isKeeper
      ? KEEPER_POSITIONS[idx - players.length]
      : state.matchMode === '1v1' && KICKOFF_POSITIONS_1V1[idx]
        ? KICKOFF_POSITIONS_1V1[idx]
        : KICKOFF_POSITIONS[idx];
    p.x = start.x;
    p.y = 0;
    p.z = start.z;
    p.vx = 0;
    p.vy = 0;
    p.vz = 0;
    p.facing = start.facing;
    p.state = 'normal';
    p.stateTimer = 0;
    p.ragdollGroundTimer = 0;
    p.fintaTimer = 0;
    p.kickAnim = 0;
    p.diveCooldown = 0;
    p.model.bodyGroup.rotation.set(0, 0, 0);
    p.model.bodyGroup.position.y = 0.72;
  });
}

function updateScoreboardUI() {
  scoreBlueEl.textContent = String(state.scoreBlue);
  scoreRedEl.textContent = String(state.scoreRed);
  const secs = Math.max(0, Math.ceil(state.timeLeft));
  const m = String(Math.floor(secs / 60)).padStart(2, '0');
  const s = String(secs % 60).padStart(2, '0');
  matchClockEl.textContent = `${m}:${s}`;
}

function startMatch() {
  audio.unlock();
  state.phase = 'playing';
  state.timeLeft = state.matchDurationSec;
  state.scoreBlue = 0;
  state.scoreRed = 0;
  state.stats = {
    blue: { shots: 0, tackles: 0 },
    red: { shots: 0, tackles: 0 },
  };

  // Preenche qualquer vaga sem celular com Bot inteligente (ou teclado no J1)
  players.forEach((p, idx) => {
    p.isBot = !connectedPeers[idx];
  });

  resetPositionsForKickoff();
  updateScoreboardUI();

  lobbyOverlay.classList.add('hidden');
  fulltimeOverlay.classList.add('hidden');
  goalBannerEl.classList.add('hidden');
  scoreboardEl.classList.remove('hidden');
  matchDockEl.classList.remove('hidden');

  audio.playWhistle('kickoff');
}

function startPreviewMatch() {
  audio.setMuted(true);
  state.phase = 'playing';
  state.timeLeft = 180;
  state.scoreBlue = 0;
  state.scoreRed = 0;
  players.forEach((p) => {
    p.isBot = true;
  });
  resetPositionsForKickoff();
  lobbyOverlay.style.display = 'none';
  lobbyOverlay.classList.add('hidden');
  fulltimeOverlay.classList.add('hidden');
  goalBannerEl.classList.add('hidden');
  scoreboardEl.classList.add('hidden');
  matchDockEl.classList.add('hidden');
}

function togglePause() {
  if (state.phase === 'playing') {
    state.phase = 'paused';
    pauseBtn.textContent = 'Continuar';
  } else if (state.phase === 'paused') {
    state.phase = 'playing';
    pauseBtn.textContent = 'Pausar';
  }
}

function toggleCameraPreset() {
  state.camPreset = state.camPreset === 'fifa' ? 'wide' : 'fifa';
  toggleCamBtn.textContent = state.camPreset === 'fifa' ? 'Câmera: FIFA' : 'Câmera: Ampla';
}

function onGoalScored(scoringTeam) {
  if (state.phase !== 'playing') return;
  state.phase = 'goal';
  state.goalTimer = 2.6;
  state.camShake = 0.55;

  if (scoringTeam === 'blue') state.scoreBlue += 1;
  else state.scoreRed += 1;
  updateScoreboardUI();

  const scorer =
    ball.lastTouchedBy && ball.lastTouchedBy.team === scoringTeam
      ? `${ball.lastTouchedBy.label} · ${scoringTeam === 'blue' ? 'Time Azul' : 'Time Vermelho'}`
      : scoringTeam === 'blue'
        ? 'Time Azul marcou!'
        : 'Time Vermelho marcou!';

  goalSubEl.textContent = scorer;
  if (!isPreviewMode) {
    goalBannerEl.classList.remove('hidden');
  }

  allActors.forEach((p) => {
    if (p.team === scoringTeam && p.state !== 'ragdoll') {
      p.state = 'celebrate';
    }
  });

  particles.spawnGoalConfetti(ball.x, ball.z, scoringTeam);
  audio.playWhistle('goal');
  audio.playGoalCelebration();
}

function finishMatch() {
  state.phase = 'fulltime';
  audio.playWhistle('fulltime');
  goalBannerEl.classList.add('hidden');

  const winnerEl = document.getElementById('winner-heading');
  if (state.scoreBlue > state.scoreRed) {
    winnerEl.textContent = 'TIME AZUL VENCEU!';
    winnerEl.style.color = '#60a5fa';
  } else if (state.scoreRed > state.scoreBlue) {
    winnerEl.textContent = 'TIME VERMELHO VENCEU!';
    winnerEl.style.color = '#f87171';
  } else {
    winnerEl.textContent = 'EMPATE EMOCIONANTE!';
    winnerEl.style.color = '#facc15';
  }

  document.getElementById('final-score-text').textContent =
    `AZUL ${state.scoreBlue} × ${state.scoreRed} VERMELHO`;
  document.getElementById('stat-blue-shots').textContent = String(state.stats.blue.shots);
  document.getElementById('stat-red-shots').textContent = String(state.stats.red.shots);
  document.getElementById('stat-blue-tackles').textContent = String(state.stats.blue.tackles);
  document.getElementById('stat-red-tackles').textContent = String(state.stats.red.tackles);

  fulltimeOverlay.classList.remove('hidden');
}

// Eventos dos botões da UI
function applyKeeperDifficulty(diff) {
  state.keeperDifficulty = diff;
  const label = KEEPER_PROFILES[diff]?.label || 'Médio';
  if (keeperDiffBtn) {
    keeperDiffBtn.textContent = diff === 'off' ? 'Sem Goleiro' : `Goleiro: ${label}`;
  }
  document.querySelectorAll('.seg-btn[data-keeper]').forEach((b) => {
    b.classList.toggle('active', b.dataset.keeper === diff);
  });
  const enabled = diff !== 'off';
  goalkeepers.forEach((gk) => {
    gk.model.root.visible = enabled;
  });
}

document.querySelectorAll('.seg-btn[data-mins]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.seg-btn[data-mins]').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    state.matchDurationSec = Number(btn.dataset.mins) * 60;
  });
});

document.querySelectorAll('.seg-btn[data-keeper]').forEach((btn) => {
  btn.addEventListener('click', () => {
    applyKeeperDifficulty(btn.dataset.keeper);
  });
});

if (keeperDiffBtn) {
  const order = ['easy', 'medium', 'hard', 'off'];
  keeperDiffBtn.addEventListener('click', () => {
    const next = order[(order.indexOf(state.keeperDifficulty) + 1) % order.length];
    applyKeeperDifficulty(next);
  });
}

function applyQualityMode(mode, autoTier = 0, persist = true) {
  state.qualityMode = mode;
  let tier = 'normal';
  if (mode === 'ultra') tier = 'ultra';
  else if (mode === 'light') tier = 'light';
  else if (mode === 'auto') {
    tier = autoTier >= 2 ? 'ultra' : autoTier === 1 ? 'light' : 'normal';
  }
  state.activeTier = tier;

  const isUltra = tier === 'ultra';
  const isLightOrUltra = tier === 'light' || isUltra;

  renderer.setPixelRatio(computeTargetPixelRatio(tier));
  renderer.toneMapping = isUltra ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = isUltra ? 1.0 : 1.08;

  const wantShadows = !isSoftwareGl && !isLightOrUltra;
  if (renderer.shadowMap.enabled !== wantShadows) {
    renderer.shadowMap.enabled = wantShadows;
    keyLight.castShadow = wantShadows;
    scene.traverse((obj) => {
      if (obj.material) {
        if (Array.isArray(obj.material)) obj.material.forEach((m) => (m.needsUpdate = true));
        else obj.material.needsUpdate = true;
      }
    });
  } else {
    keyLight.castShadow = wantShadows;
  }

  scene.fog = isLightOrUltra ? null : SCENE_FOG;
  scene.environment = isLightOrUltra ? null : envTexture;
  rimLight.visible = !isUltra;
  hemiLight.intensity = isUltra ? 1.25 : 0.85;
  keyLight.intensity = isUltra ? 1.65 : 2.2;

  stadium.setUltraLight(isUltra);
  particles.setQuality(tier);

  if (persist) {
    try {
      localStorage.setItem('futeplay_quality', mode);
    } catch {
      // ignora armazenamento bloqueado em TV
    }
  }

  if (qualityBtn) {
    if (mode === 'auto') {
      qualityBtn.textContent =
        tier === 'ultra' ? 'Gráficos: Ultra (Auto)' : tier === 'light' ? 'Gráficos: Leve (Auto)' : 'Gráficos: Auto';
    } else if (mode === 'ultra') {
      qualityBtn.textContent = 'Gráficos: Ultra Leve';
    } else if (mode === 'light') {
      qualityBtn.textContent = 'Gráficos: Leve (TV)';
    } else {
      qualityBtn.textContent = 'Gráficos: Normal';
    }
  }
  document.querySelectorAll('.seg-btn[data-quality]').forEach((b) => {
    b.classList.toggle('active', b.dataset.quality === mode);
  });
}

document.querySelectorAll('.seg-btn[data-quality]').forEach((btn) => {
  btn.addEventListener('click', () => {
    applyQualityMode(btn.dataset.quality, 0, true);
  });
});

if (qualityBtn) {
  const qOrder = ['auto', 'light', 'ultra', 'normal'];
  qualityBtn.addEventListener('click', () => {
    const next = qOrder[(qOrder.indexOf(state.qualityMode) + 1) % qOrder.length];
    applyQualityMode(next, 0, true);
  });
}

function applyMatchMode(mode) {
  state.matchMode = mode === '1v1' ? '1v1' : '2v2';
  const is1v1 = state.matchMode === '1v1';

  // Se houver celular conectado em vagas 1 ou 3 e mudar para 1x1, move para a vaga ativa livre
  if (is1v1) {
    [1, 3].forEach((extraSlot) => {
      const conn = connectedPeers[extraSlot];
      if (!conn) return;
      const targetSlot = !connectedPeers[2] ? 2 : !connectedPeers[0] ? 0 : -1;
      if (targetSlot !== -1) {
        connectedPeers[extraSlot] = null;
        connectedPeers[targetSlot] = conn;
        remoteInputs[targetSlot] = remoteInputs[extraSlot];
        remoteInputs[extraSlot] = createEmptyInput();
        conn.send({
          type: 'assigned',
          slot: targetSlot,
          number: targetSlot + 1,
          team: targetSlot < 2 ? 'blue' : 'red',
          teamLabel: targetSlot < 2 ? 'Time Azul' : 'Time Vermelho',
          label: `J${targetSlot + 1}`,
        });
      }
    });
  }

  players[1].model.root.visible = !is1v1;
  players[3].model.root.visible = !is1v1;

  const titleEl = document.querySelector('.lobby-title');
  if (titleEl) {
    titleEl.textContent = is1v1 ? 'FUTE-PLAY · FUTEBOL 1v1' : 'FUTE-PLAY · FUTEBOL 2v2';
  }
  document.querySelectorAll('.seg-btn[data-mode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.matchMode);
  });
  [0, 1, 2, 3].forEach(updateSlotUI);
  resetPositionsForKickoff();
}

document.querySelectorAll('.seg-btn[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    applyMatchMode(btn.dataset.mode);
  });
});

// Restaura preferência salva de qualidade gráfica (ex: Ultra Leve na TV)
try {
  const savedQuality =
    localStorage.getItem('futeplay_quality') || localStorage.getItem('superpelada_quality');
  if (savedQuality && ['auto', 'normal', 'light', 'ultra'].includes(savedQuality)) {
    applyQualityMode(savedQuality, 0, false);
  }
} catch {
  // ignora
}

startMatchBtn.addEventListener('click', startMatch);
rematchBtn.addEventListener('click', startMatch);
backLobbyBtn.addEventListener('click', () => {
  state.phase = 'lobby';
  fulltimeOverlay.classList.add('hidden');
  scoreboardEl.classList.add('hidden');
  matchDockEl.classList.add('hidden');
  lobbyOverlay.classList.remove('hidden');
});

lobbyBtn.addEventListener('click', () => {
  state.phase = 'lobby';
  scoreboardEl.classList.add('hidden');
  matchDockEl.classList.add('hidden');
  goalBannerEl.classList.add('hidden');
  lobbyOverlay.classList.remove('hidden');
});

pauseBtn.addEventListener('click', togglePause);
toggleCamBtn.addEventListener('click', toggleCameraPreset);
muteBtn.addEventListener('click', () => {
  const next = !audio.muted;
  audio.setMuted(next);
  muteBtn.textContent = next ? 'Som: Mudo' : 'Som: Ligado';
});

copyLinkBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(openControllerLink.href);
    copyLinkBtn.textContent = 'Link Copiado!';
    setTimeout(() => {
      copyLinkBtn.textContent = 'Copiar Link';
    }, 1800);
  } catch {
    copyLinkBtn.textContent = `Sala: ${currentRoomCode}`;
  }
});

// ---------- Câmera FIFA + Loop Principal ----------
const camTarget = new THREE.Vector3(0, 0.5, 0);
const camPos = new THREE.Vector3(0, 16.5, 23.5);
const desiredPos = new THREE.Vector3();
const desiredLook = new THREE.Vector3();

function updateCamera(dt, elapsed) {
  if (state.phase === 'lobby') {
    // Órbita suave sobre o estádio enquanto aguarda os celulares
    const angle = elapsed * 0.16;
    desiredPos.set(Math.sin(angle) * 28, 17, Math.cos(angle) * 24);
    desiredLook.set(0, 0.8, 0);
  } else {
    // Câmera estilo FIFA: lateral elevada com zoom dinâmico perto dos gols
    const nearGoalFactor = THREE.MathUtils.clamp((Math.abs(ball.x) - 10) / 12, 0, 1);
    const isWide = state.camPreset === 'wide';

    const baseHeight = isWide ? 20.5 : 15.2;
    const baseDistZ = isWide ? 27.0 : 21.5;
    const zoomFactor = isWide ? 0.12 : 0.28;

    const targetX = THREE.MathUtils.clamp(ball.x * 0.72, -16.5, 16.5);
    const targetZ = THREE.MathUtils.clamp(ball.z * 0.45, -5.5, 5.5);

    desiredPos.set(
      targetX,
      baseHeight - nearGoalFactor * 3.2,
      targetZ + baseDistZ * (1 - nearGoalFactor * zoomFactor)
    );
    desiredLook.set(
      THREE.MathUtils.clamp(ball.x * 0.86, -20, 20),
      0.6,
      THREE.MathUtils.clamp(ball.z * 0.6, -7, 7)
    );
  }

  camPos.x = THREE.MathUtils.damp(camPos.x, desiredPos.x, 4.5, dt);
  camPos.y = THREE.MathUtils.damp(camPos.y, desiredPos.y, 4.5, dt);
  camPos.z = THREE.MathUtils.damp(camPos.z, desiredPos.z, 4.5, dt);

  camTarget.x = THREE.MathUtils.damp(camTarget.x, desiredLook.x, 6.0, dt);
  camTarget.y = THREE.MathUtils.damp(camTarget.y, desiredLook.y, 6.0, dt);
  camTarget.z = THREE.MathUtils.damp(camTarget.z, desiredLook.z, 6.0, dt);

  camera.position.copy(camPos);
  if (state.camShake > 0) {
    state.camShake = Math.max(0, state.camShake - dt * 1.6);
    camera.position.x += (Math.random() - 0.5) * state.camShake;
    camera.position.y += (Math.random() - 0.5) * state.camShake * 0.7;
  }
  camera.lookAt(camTarget);
}

function getPlayerInput(player, activePlayers, dt) {
  const idx = player.slotIndex;
  // Se houver celular conectado neste slot, usa o gamepad SNES remoto
  if (connectedPeers[idx]) {
    const inp = remoteInputs[idx];
    const out = {
      dx: inp.dx,
      dz: inp.dz,
      shoot: inp.shoot,
      pass: inp.pass,
      tackle: inp.tackle,
      finta: inp.finta,
    };
    inp.shoot = false;
    inp.pass = false;
    inp.tackle = false;
    inp.finta = false;
    return out;
  }

  // Se J1 estiver sem celular e houver tecla pressionada no PC, usa o teclado
  const kbActive =
    idx === 0 &&
    (keyboardState.up ||
      keyboardState.down ||
      keyboardState.left ||
      keyboardState.right ||
      keyboardState.shoot ||
      keyboardState.pass ||
      keyboardState.tackle ||
      keyboardState.finta);

  if (kbActive) {
    player.isBot = false;
    const dx = (keyboardState.right ? 1 : 0) - (keyboardState.left ? 1 : 0);
    const dz = (keyboardState.down ? 1 : 0) - (keyboardState.up ? 1 : 0);
    const out = {
      dx,
      dz,
      shoot: keyboardState.shoot,
      pass: keyboardState.pass,
      tackle: keyboardState.tackle,
      finta: keyboardState.finta,
    };
    keyboardState.shoot = false;
    keyboardState.pass = false;
    keyboardState.tackle = false;
    keyboardState.finta = false;
    return out;
  }

  player.isBot = true;
  return computeBotInput(player, activePlayers, ball, dt);
}

// Pre-warm shaders em GPU real
if (!isSoftwareGl) {
  renderer.compile(scene, camera);
}

const clock = new THREE.Clock();
let frameId = 0;

function afterDraw(cb) {
  const gl = renderer.getContext();
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const poll = () => {
    const st = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
    if (st === gl.UNSIGNALED) {
      frameId = window.setTimeout(poll, 5);
    } else {
      if (sync) gl.deleteSync(sync);
      frameId = window.setTimeout(cb, 80);
    }
  };
  frameId = window.setTimeout(poll, 5);
}

let lastFrameNow = performance.now();
let perfSampleCount = 0;
let perfSampleSum = 0;
let slowWindowStreak = 0;

function tick() {
  const now = performance.now();
  const realFrameMs = now - lastFrameNow;
  lastFrameNow = now;

  // Monitor automático de FPS em 2 estágios para Smart TVs / dispositivos antigos
  if (!isSoftwareGl && state.qualityMode === 'auto' && state.activeTier !== 'ultra' && realFrameMs < 250) {
    perfSampleCount += 1;
    perfSampleSum += realFrameMs;
    if (perfSampleCount >= 30) {
      const avgMs = perfSampleSum / perfSampleCount;
      perfSampleCount = 0;
      perfSampleSum = 0;
      const thresholdMs = state.activeTier === 'normal' ? 42 : 48;
      if (avgMs > thresholdMs) {
        slowWindowStreak += 1;
        if (slowWindowStreak >= 2) {
          slowWindowStreak = 0;
          const nextAutoTier = state.activeTier === 'normal' ? 1 : 2;
          applyQualityMode('auto', nextAutoTier, false);
        }
      } else {
        slowWindowStreak = 0;
      }
    }
  }

  const dt = Math.min(0.04, clock.getDelta());
  const elapsed = clock.getElapsedTime();

  if (state.phase === 'playing' || state.phase === 'goal') {
    if (state.phase === 'playing') {
      state.timeLeft -= dt;
      updateScoreboardUI();
      if (state.timeLeft <= 0) {
        if (isPreviewMode) state.timeLeft = 180;
        else finishMatch();
      }
    } else if (state.phase === 'goal') {
      state.goalTimer -= dt;
      if (state.goalTimer <= 0) {
        goalBannerEl.classList.add('hidden');
        state.phase = 'playing';
        resetPositionsForKickoff();
        audio.playWhistle('kickoff');
      }
    }

    stepBallPhysics(
      ball,
      dt,
      audio,
      particles,
      onGoalScored,
      (shakeAmt) => {
        state.camShake = Math.max(state.camShake, shakeAmt);
      }
    );

    const activePlayers = getActivePlayers();
    const activeActors = state.keeperDifficulty === 'off' ? activePlayers : [...activePlayers, ...goalkeepers];

    activeActors.forEach((p) => {
      let inp;
      if (state.phase === 'goal') {
        inp = { dx: 0, dz: 0, shoot: false, pass: false, tackle: false, finta: false };
      } else if (p.isKeeper) {
        inp = computeGoalkeeperInput(p, ball, dt, state.keeperDifficulty);
      } else {
        inp = getPlayerInput(p, activePlayers, dt);
      }
      stepPlayerPhysics(
        p,
        inp,
        activeActors,
        ball,
        dt,
        audio,
        particles,
        handleSwapSlot,
        (team, statKey) => {
          state.stats[team][statKey] += 1;
        }
      );
    });

    resolvePlayerCollisions(activeActors, audio, particles, ball);
  }

  // Sincroniza modelos 3D com estado físico
  ball.mesh.position.set(ball.x, ball.y, ball.z);
  ballShadow.position.set(ball.x, 0.024, ball.z);
  const ballScaleShadow = Math.max(0.4, 1 - (ball.y - BALL_RADIUS) * 0.14);
  ballShadow.scale.setScalar(ballScaleShadow);
  ballShadow.material.opacity = 0.6 * ballScaleShadow;

  const visibleActors = [...getActivePlayers(), ...goalkeepers];
  visibleActors.forEach((p) => {
    p.model.root.position.set(p.x, p.y, p.z);
    p.model.root.rotation.y = p.facing;
    animateCartoonPlayer(p, dt, elapsed);
  });

  if (state.activeTier !== 'ultra') {
    particles.update(dt);
  }
  stadium.update(elapsed, state.phase === 'goal' ? 1 : 0);
  updateCamera(dt, elapsed);

  renderer.render(scene, camera);

  if (isSoftwareGl) {
    afterDraw(tick);
  } else {
    frameId = requestAnimationFrame(tick);
  }
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(computeTargetPixelRatio(state.activeTier));
});

// Inicializa PeerJS (ou modo prévia ao vivo) e começa o loop 3D
if (isPreviewMode) {
  startPreviewMatch();
} else {
  initPeerHost();
}
tick();
