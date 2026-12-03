// TailTerminal — Christmas & New Year theme: the ONLY theme.
// <html> always carries class="xmas" (see index.html), so there is no
// toggle and no saved preference. This module only runs the lightweight
// canvas snowfall (no external libraries). It respects
// prefers-reduced-motion and pauses while the tab is hidden.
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

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { cancelAnimationFrame(raf); running = false; }
  else startSnow();
});

// The Christmas theme is permanent: start the snowfall on load.
startSnow();
