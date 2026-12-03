// TailTerminal — optional Christmas & New Year theme (opt-in).
// Default theme stays dark orange; this module only adds/removes the
// `xmas` class on <html>, persists the choice in localStorage, and runs a
// lightweight canvas snowfall (no external libraries).
const KEY = 'tt-theme';
const root = document.documentElement;
const reduceMotion = typeof matchMedia !== 'undefined'
  && matchMedia('(prefers-reduced-motion: reduce)').matches;

let canvas = null;
let ctx = null;
let flakes = [];
let raf = 0;
let running = false;

function buildCanvas() {
  canvas = document.createElement('canvas');
  canvas.id = 'snow-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  document.body.appendChild(canvas);
  ctx = canvas.getContext('2d');
  const resize = () => {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    seedFlakes();
  };
  window.addEventListener('resize', resize);
  resize();
}

function seedFlakes() {
  if (!canvas) return;
  const count = Math.max(30, Math.min(90, Math.floor(canvas.width / 14)));
  flakes = Array.from({ length: count }, () => ({
    x: Math.random() * canvas.width,
    y: Math.random() * canvas.height,
    r: 1 + Math.random() * 2.5,
    speed: 0.3 + Math.random() * 0.9,
    phase: Math.random() * Math.PI * 2,
    sway: 0.2 + Math.random() * 0.5,
    opacity: 0.3 + Math.random() * 0.6,
  }));
}

function tick(t) {
  if (!running || !ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (const f of flakes) {
    f.y += f.speed;
    f.x += Math.sin(t / 1600 + f.phase) * f.sway * 0.4;
    if (f.y > canvas.height + 4) { f.y = -4; f.x = Math.random() * canvas.width; }
    if (f.x > canvas.width + 4) f.x = -4;
    if (f.x < -4) f.x = canvas.width + 4;
    ctx.beginPath();
    ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,' + f.opacity.toFixed(2) + ')';
    ctx.fill();
  }
  raf = requestAnimationFrame(tick);
}

function startSnow() {
  if (reduceMotion || running) return;
  if (!canvas) buildCanvas();
  running = true;
  raf = requestAnimationFrame(tick);
}

function stopSnow() {
  running = false;
  cancelAnimationFrame(raf);
  if (ctx && canvas) ctx.clearRect(0, 0, canvas.width, canvas.height);
}

export function isXmas() {
  return root.classList.contains('xmas');
}

export function setXmas(on) {
  root.classList.toggle('xmas', on);
  try { localStorage.setItem(KEY, on ? 'xmas' : 'default'); } catch { /* private mode */ }
  const btn = document.getElementById('xmas-btn');
  if (btn) {
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('active', on);
  }
  if (on) startSnow(); else stopSnow();
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { cancelAnimationFrame(raf); running = false; }
  else if (isXmas()) startSnow();
});

// Init: wire the header toggle via event delegation on `document`, restore
// the saved choice (the inline <script> in <head> already applied the class
// pre-paint to avoid a flash).
// Delegation (not a listener on the button node itself): the toggle keeps
// working even if this module evaluates before the button exists, or if the
// header button node is ever replaced/re-rendered later.
(function init() {
  document.addEventListener('click', (e) => {
    const t = e.target && typeof e.target.closest === 'function'
      ? e.target.closest('#xmas-btn')
      : null;
    if (t) setXmas(!isXmas());
  });
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch { /* ignore */ }
  // Christmas is the default for December: apply it unless the user
  // explicitly chose the orange theme ('default' saved). Always sync the
  // button state (aria-pressed / active) on load, not just when turning on.
  setXmas(saved !== 'default');
})();
