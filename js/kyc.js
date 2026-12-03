// TailTerminal — Verify Identity: KYC demo prototype.
//
// HONEST PROTOTYPE ONLY. Real identity verification needs a KYC provider
// (liveness detection, face matching, document checks) plus a server to
// talk to — this static terminal has neither. Nothing on this tab verifies
// anyone, and nothing here is a real KYC result.
//
// What this tab does:
// - Explains the purpose: one verified human per account, so bots and
//   sybil accounts cannot flood the airdrop community; only the
//   verification STATUS (verified / unverified) would ever be reported to
//   the event platform. Face data never leaves the device.
// - Runs a client-side camera walkthrough: face centered, turn head left,
//   turn head right, review one snapshot. The user advances each step
//   manually — head-turn DETECTION IS NOT PERFORMED in this prototype,
//   and the UI says so on every step.
// - The snapshot is captured to a canvas data URL kept in memory only:
//   never uploaded anywhere, never written to localStorage.
// - If the camera is denied or unavailable, the flow stops with an honest
//   message — never a fake success.
import { esc } from './api.js';

export const DEMO_LABEL = 'Demo — prototype, not a real KYC result';

export const KYC_STEPS = [
  { id: 'center', title: 'Step 1 · Face centered', text: 'Look at the camera and center your face in the frame.' },
  { id: 'left', title: 'Step 2 · Turn head left', text: 'Slowly turn your head to your left, then back to center.' },
  { id: 'right', title: 'Step 3 · Turn head right', text: 'Slowly turn your head to your right, then back to center.' },
  { id: 'review', title: 'Step 4 · Review snapshot', text: 'Check the snapshot captured from your camera below.' },
];

// Next step index, or null when the walkthrough is finished.
export function nextStepIndex(i) {
  return i + 1 < KYC_STEPS.length ? i + 1 : null;
}

// Captures one video frame to a PNG data URL (memory only). Returns null
// when the environment cannot provide a 2D canvas context.
export function captureSnapshot(video) {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

function stopStream(stream) {
  try {
    (stream?.getTracks?.() || []).forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
  } catch { /* ignore */ }
}

function cameraErrorText(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Camera access was denied. The demo cannot run without camera permission.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return 'No camera was found on this device, or it does not meet the requested settings.';
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'The camera could not be started — it may be in use by another app.';
  }
  return 'The camera could not be started' + (err?.message ? ' (' + err.message + ')' : '') + '.';
}

// opts.mediaDevices overrides navigator.mediaDevices (tests inject a fake).
export function renderKyc(panel, opts = {}) {
  const mediaDevices = opts.mediaDevices
    ?? (typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined);
  let stream = null;
  let step = 0;
  let snapshotUrl = null;

  function demoBadge() {
    return `<p class="kyc-demo-badge">${esc(DEMO_LABEL)}</p>`;
  }

  function drawIntro() {
    stopStream(stream);
    stream = null;
    step = 0;
    snapshotUrl = null;
    panel.innerHTML = `
    <h1>Verify Identity</h1>
    ${demoBadge()}
    <p class="lead">One verified human per account — so bots and sybil accounts cannot flood the airdrop community, and the community stays real for the long term.</p>
    <div class="card">
      <h2 style="margin-top:0">How this would work</h2>
      <p>Real identity verification needs a KYC provider (liveness detection, face matching, document checks) plus a server. This terminal has neither, so this tab is a <b>prototype walkthrough</b>, not a verification.</p>
      <p>When a real check runs, only the verification <b>status</b> (verified / unverified) would ever be reported to the event platform. <b>Face data never leaves the device</b> — the snapshot below is kept in memory only, never uploaded and never saved.</p>
      <p class="hint">Steps: face centered → turn head left → turn head right → review snapshot. You advance each step yourself — head-turn detection is not performed in this prototype.</p>
      <p><button class="btn btn-primary" id="kyc-start" type="button">Start verification</button></p>
    </div>`;
    panel.querySelector('#kyc-start').addEventListener('click', start);
  }

  function drawFallback(message) {
    stopStream(stream);
    stream = null;
    panel.innerHTML = `
    <h1>Verify Identity</h1>
    ${demoBadge()}
    <div class="error">${esc(message)}</div>
    <p><b>No verification was performed.</b> Nothing was checked, and no result was recorded.</p>
    <p><button class="btn" id="kyc-retry" type="button">Try again</button></p>`;
    panel.querySelector('#kyc-retry').addEventListener('click', drawIntro);
  }

  async function start() {
    if (!mediaDevices?.getUserMedia) {
      drawFallback('Camera unavailable — this device or browser does not provide camera access, so the demo cannot run here.');
      return;
    }
    let s;
    try {
      s = await mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
    } catch (e) {
      drawFallback(cameraErrorText(e));
      return;
    }
    stream = s;
    step = 0;
    snapshotUrl = null;
    drawCamera();
  }

  function drawCamera() {
    panel.innerHTML = `
    <h1>Verify Identity</h1>
    ${demoBadge()}
    <div class="card">
      <video id="kyc-video" class="kyc-video" autoplay muted playsinline></video>
      <div id="kyc-snapshot-wrap"></div>
      <h2 id="kyc-step-title" style="margin-top:12px"></h2>
      <p id="kyc-step-text"></p>
      <p class="hint">Head-turn detection is not performed in this prototype — advance when you have done the pose.</p>
      <p>
        <button class="btn btn-primary" id="kyc-next" type="button">Next</button>
        <button class="btn" id="kyc-stop" type="button">Stop camera</button>
      </p>
    </div>`;
    const video = panel.querySelector('#kyc-video');
    try { video.srcObject = stream; } catch { /* jsdom / old browsers */ }
    try {
      const p = video.play?.();
      if (p && p.catch) p.catch(() => {});
    } catch { /* play() may throw synchronously in some environments */ }
    panel.querySelector('#kyc-next').addEventListener('click', onNext);
    panel.querySelector('#kyc-stop').addEventListener('click', drawIntro);
    showStep();
  }

  function showStep() {
    const st = KYC_STEPS[step];
    panel.querySelector('#kyc-step-title').textContent = st.title;
    panel.querySelector('#kyc-step-text').textContent = st.text;
    const nextBtn = panel.querySelector('#kyc-next');
    nextBtn.textContent = step === KYC_STEPS.length - 1 ? 'Finish' : 'Next';
    if (step === KYC_STEPS.length - 1) {
      // Review step: capture one frame, then switch the camera off.
      snapshotUrl = captureSnapshot(panel.querySelector('#kyc-video'));
      stopStream(stream);
      stream = null;
      const wrap = panel.querySelector('#kyc-snapshot-wrap');
      const video = panel.querySelector('#kyc-video');
      if (video) video.style.display = 'none';
      wrap.innerHTML = snapshotUrl
        ? `<img class="kyc-snapshot" src="${snapshotUrl}" alt="Snapshot preview">`
        : `<p class="notice">Snapshot preview unavailable in this environment — the camera frame could not be captured here.</p>`;
    }
  }

  function onNext() {
    const next = nextStepIndex(step);
    if (next === null) {
      drawResult();
      return;
    }
    step = next;
    showStep();
  }

  function drawResult() {
    stopStream(stream);
    stream = null;
    panel.innerHTML = `
    <h1>Verify Identity</h1>
    ${demoBadge()}
    <div class="card">
      <h2 style="margin-top:0">Demo complete — this is a prototype, not a real KYC result.</h2>
      <p>You walked through all ${KYC_STEPS.length} steps: face centered, head left, head right, snapshot review.</p>
      <p>Nothing was verified: no liveness detection ran, no face was matched, and no result was recorded. The snapshot was kept in memory only — it was never uploaded and never saved.</p>
      <p class="hint">In a real flow, only the status (verified / unverified) would be reported to the event platform. Face data never leaves the device.</p>
      <p><button class="btn" id="kyc-again" type="button">Start over</button></p>
    </div>`;
    panel.querySelector('#kyc-again').addEventListener('click', drawIntro);
  }

  drawIntro();
}
