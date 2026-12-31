// "The Pack": PaceUp's one piece of art. Light trails run to the sunrise, one line for every person going;
// when you join, your own white line runs out to meet them. The sky follows the activity's start time.
import { useEffect, useRef } from "react";

const SKY = {
  dawn: { top: "#04141c", mid: "#0b3644", low: "#8a3f35", glow: "#ff7a45", core: "#ffd9a0", hills: ["#2a4650", "#12303b", "#071d26"], ground: "#051a23" },
  day: { top: "#0a4a63", mid: "#2585a0", low: "#9fd0cf", glow: "#ffe2ae", core: "#fffaf0", hills: ["#5f9fa8", "#2b6f7e", "#0f4252"], ground: "#082f3d" },
  dusk: { top: "#0e1230", mid: "#3a2a56", low: "#a3455a", glow: "#ff6b4a", core: "#ffc48a", hills: ["#4a3a5c", "#2a2444", "#14142c"], ground: "#0c0e20" },
  night: { top: "#030b14", mid: "#08202f", low: "#12404f", glow: "#3f8f9c", core: "#cfe9e6", hills: ["#12333f", "#0a222d", "#05151d"], ground: "#030e15" }
};
const MAX_LINES = 60;
const skyForHour = (h) => (h < 4 || h >= 20 ? "night" : h < 8 ? "dawn" : h < 16 ? "day" : "dusk");
/** The sky for a start time: an ISO date, or "HH:MM" from a form. */
export function skyAt(time) {
  if (!time) return "dawn";
  const h = /^\d{1,2}:\d{2}/.test(time) ? Number(time.split(":")[0]) : new Date(time).getHours();
  return Number.isFinite(h) ? skyForHour(h) : "dawn";
}

const hash = (n) => { const s = Math.sin(n * 127.1 + 11.7) * 43758.5453; return s - Math.floor(s); };

/** Sky, sun, hills and ground. Only changes with the size or the sky, so it is painted once and reused. */
function drawScene(ctx, W, H, { sky, sunX, horizon }) {
  const k = SKY[sky] || SKY.dawn, hy = H * horizon, sx = W * sunX, R = Math.max(W, H);
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
  let g = ctx.createLinearGradient(0, 0, 0, hy);
  g.addColorStop(0, k.top); g.addColorStop(0.55, k.mid); g.addColorStop(1, k.low);
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, hy + 2);
  ctx.globalCompositeOperation = "screen";
  const gr = Math.min(R * 0.36, H * 0.5);
  ctx.save(); ctx.translate(sx, hy); ctx.scale(1.45, 0.8);
  g = ctx.createRadialGradient(0, 0, 0, 0, 0, gr);
  [[0, "ff"], [0.06, "ee"], [0.16, "a0"], [0.3, "5c"], [0.5, "28"], [0.72, "0c"], [1, "00"]].forEach(([a, h], i) => g.addColorStop(a, (i < 2 ? k.core : k.glow) + h));
  ctx.fillStyle = g; ctx.fillRect(-gr, -gr, 2 * gr, 2 * gr); ctx.restore();
  ctx.globalCompositeOperation = "source-over";
  k.hills.forEach((c, i) => {
    const amp = H * [0.075, 0.055, 0.03][i], base = hy - H * [0.012, 0.004, -0.004][i];
    ctx.beginPath(); ctx.moveTo(0, hy + 4);
    for (let x = 0; x <= W + 6; x += 6) {
      const u = x / Math.max(W, 600) + i * 3.7, dip = 1 - Math.exp(-(((x - sx) / (W * [0.17, 0.13, 0.1][i])) ** 2));
      const n = (0.55 + 0.45 * Math.sin(u * 5.1 + i)) * (0.7 + 0.3 * Math.sin(u * 13 + i * 2)) + 0.12 * Math.sin(u * 31 + i);
      ctx.lineTo(x, base - amp * Math.max(0, n) * (0.12 + 0.88 * dip));
    }
    ctx.lineTo(W, hy + 4); ctx.closePath(); ctx.fillStyle = c; ctx.fill();
    g = ctx.createRadialGradient(sx, hy, 0, sx, hy, R * 0.3);
    g.addColorStop(0, k.core); g.addColorStop(0.3, `${k.glow}aa`); g.addColorStop(1, `${k.glow}00`);
    ctx.strokeStyle = g; ctx.lineWidth = 1.2; ctx.stroke();
  });
  g = ctx.createLinearGradient(0, hy, 0, H);
  g.addColorStop(0, k.hills[2]); g.addColorStop(0.25, k.ground); g.addColorStop(1, k.ground);
  ctx.fillStyle = g; ctx.fillRect(0, hy, W, H - hy);
  ctx.globalCompositeOperation = "screen";
  g = ctx.createLinearGradient(0, hy - H * 0.03, 0, hy + H * 0.05);
  g.addColorStop(0, `${k.low}00`); g.addColorStop(0.6, `${k.low}66`); g.addColorStop(1, `${k.low}00`);
  ctx.fillStyle = g; ctx.fillRect(0, hy - H * 0.03, W, H * 0.08);
  ctx.globalCompositeOperation = "lighter";
  g = ctx.createRadialGradient(sx, hy, 0, sx, hy, R * 0.34);
  [[0, "77"], [0.2, "3c"], [0.45, "16"], [1, "00"]].forEach(([a, h]) => g.addColorStop(a, k.glow + h));
  ctx.save(); ctx.beginPath(); ctx.rect(0, hy, W, H - hy); ctx.clip();
  ctx.translate(0, hy); ctx.scale(1, 0.45); ctx.translate(0, -hy);
  ctx.fillStyle = g; ctx.fillRect(0, hy, W, R); ctx.restore();
  ctx.globalCompositeOperation = "source-over";
}

/** One line per person: apart near you, one pack by the horizon. joined 0..1 is how far your own line has run. */
function drawLines(ctx, W, H, t, { people, joined, sky, sunX, horizon }) {
  const hy = H * horizon, sx = W * sunX, Hn = H - hy, wide = Math.min(W, H * 1.15);
  const pt = (i, u, you) => {
    const d = 1 - u, p = d ** 2.1, off = you ? 0.04 : ((i * 0.618034) % 1) * 2 - 1;
    const drift = Math.sin(t * 0.25 + hash(i) * 6.28) * 0.05 + Math.sin(d * 7 + hash(i + 9) * 6.28) * 0.1 * d;
    const spread = 0.012 + 0.1 * d + 1.05 * d ** 3.2;
    const bend = 0.62 * Math.sin(d * 4.1 + 0.15) * d ** 1.05 * (sunX > 0.55 ? -1 : 1);
    return [sx + wide * (bend * 0.55 + (off * 0.62 + drift) * spread) + (W * 0.5 - sx) * d ** 1.6 * 0.75, hy + Hn * 1.08 * p];
  };
  const M = 46;
  ctx.globalCompositeOperation = "lighter"; ctx.lineCap = "butt";
  const cols = sky === "night" ? ["#ff8a55", "#ffb27a", "#ffd9a8", "#8fd0d6"] : ["#ff6a3a", "#ff8a4e", "#ffb06a", "#ffdca8"];
  for (let i = 0; i < Math.min(MAX_LINES, people); i++) {
    ctx.strokeStyle = cols[Math.floor(hash(i + 1) * 4)];
    const pts = Array.from({ length: M + 1 }, (_, j) => pt(i, j / M));
    const ph = (t * (0.05 + hash(i + 3) * 0.035) + hash(i + 5)) % 1.15;
    for (const [w, a] of [[9, 0.1], [2.3, 0.95]]) {
      for (let j = 1; j <= M; j++) {
        const u = j / M, e = u - ph, pulse = e < 0 ? Math.exp(e * 7) : Math.exp(-e * 60);
        ctx.globalAlpha = Math.min(1, a * (0.24 + 0.24 * u + 0.9 * pulse));
        ctx.lineWidth = w * (0.25 + (1 - u) ** 1.3);
        ctx.beginPath(); ctx.moveTo(pts[j - 1][0], pts[j - 1][1]); ctx.lineTo(pts[j][0], pts[j][1]); ctx.stroke();
      }
    }
  }
  if (joined > 0) {
    const e = 1 - (1 - joined) ** 2, Q = 60;
    const spine = Array.from({ length: Q + 1 }, (_, q) => {
      const u = (q / Q) * e, p = pt(777, u, true), n = pt(777, Math.min(1, u + 0.01), true), m = pt(777, Math.max(0, u - 0.01), true);
      const dx = n[0] - m[0], dy = n[1] - m[1], l = Math.hypot(dx, dy) || 1;
      return { p, nx: -dy / l, ny: dx / l, k: 0.25 + (1 - u) ** 1.3 };
    });
    const ribbon = (w, color, a) => {
      ctx.globalAlpha = a; ctx.fillStyle = color; ctx.beginPath();
      spine.forEach(({ p, nx, ny, k }, q) => { const h = (w / 2) * k; q ? ctx.lineTo(p[0] + nx * h, p[1] + ny * h) : ctx.moveTo(p[0] + nx * h, p[1] + ny * h); });
      for (let q = Q; q >= 0; q--) { const { p, nx, ny, k } = spine[q], h = (w / 2) * k; ctx.lineTo(p[0] - nx * h, p[1] - ny * h); }
      ctx.closePath(); ctx.fill();
    };
    for (let q = 0; q < 9; q++) ribbon(34 - q * 3.3, q < 5 ? "#ff9a5c" : "#ffc394", 0.045);
    ribbon(5, "#ffffff", 1);
  }
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
}

/** One still frame, for pictures (the recap card). */
export function drawPack(ctx, W, H, scene) {
  drawScene(ctx, W, H, scene);
  drawLines(ctx, W, H, 6, scene);
}

const calm = () => window.matchMedia?.("(prefers-reduced-motion: reduce)");

/**
 * The moving art, filling its parent. sunX/horizon place the sun; the *Tall pair applies when the box is
 * taller than wide (phones). It rests when off screen, and slows down by itself on phones that struggle.
 */
export function Pack({ people = 18, joined = false, sky = "dawn", sunX = 0.36, horizon = 0.5, sunXTall = 0.64, horizonTall = 0.46 }) {
  const canvas = useRef(null), props = useRef({}), wake = useRef(() => {});
  props.current = { people: Math.max(0, Math.min(MAX_LINES, people)), joined, sky, sunX, horizon, sunXTall, horizonTall };
  useEffect(() => { wake.current(); }, [people, joined, sky, sunX, horizon, sunXTall, horizonTall]);
  useEffect(() => {
    const el = canvas.current, ctx = el.getContext("2d"), motion = calm();
    if (!ctx) return undefined;
    let raf = 0, last = 0, t = 6, shown = true, j = 0, n = props.current.people;
    let scene = null, sceneKey = "", old = null, fade = 1, gap = 30, scale = 1.5, cost = 0, frames = 0;
    const paint = (W, H, r, s) => {
      const c = document.createElement("canvas"); c.width = el.width; c.height = el.height;
      const x = c.getContext("2d"); x.setTransform(r, 0, 0, r, 0, 0); drawScene(x, W, H, s); return c;
    };
    const tick = (now) => {
      const still = motion?.matches;
      raf = still ? 0 : requestAnimationFrame(tick);
      if (!shown || (!still && now - last < gap)) return;
      const dt = Math.min(0.05, (now - last) / 1000 || 0.03); last = now;
      const p = props.current, goal = p.joined ? 1 : 0;
      if (still) { j = goal; n = p.people; }
      else {
        t += dt;
        j += Math.max(-dt * 2, Math.min(dt / 1.1, goal - j));
        n += Math.max(-dt * 12, Math.min(dt * 9, p.people - n));
      }
      const W = el.clientWidth, H = el.clientHeight;
      if (!W || !H) return;
      const began = performance.now(), r = Math.min(scale, window.devicePixelRatio || 1), w = Math.round(W * r), h = Math.round(H * r), tall = H > W;
      const s = { sky: p.sky, sunX: tall ? p.sunXTall : p.sunX, horizon: tall ? p.horizonTall : p.horizon };
      const key = `${w},${h},${s.sky},${s.sunX},${s.horizon}`;
      if (key !== sceneKey) {
        const sized = el.width === w && el.height === h;
        if (!sized) { el.width = w; el.height = h; }
        old = sized && scene && !still ? scene : null; fade = old ? 0 : 1;
        scene = paint(W, H, r, s); sceneKey = key;
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      if (old) { fade = Math.min(1, fade + dt / 0.6); ctx.drawImage(old, 0, 0); ctx.globalAlpha = fade; if (fade === 1) old = null; }
      ctx.drawImage(scene, 0, 0);
      ctx.setTransform(r, 0, 0, r, 0, 0);
      drawLines(ctx, W, H, t, { ...s, people: Math.round(n), joined: j });
      // A slow phone gets fewer, coarser frames rather than a stuttering page.
      cost += performance.now() - began;
      if (++frames === 20) { if (cost / frames > 14 && gap < 90) { gap += 30; scale = 1; } cost = 0; frames = 0; }
    };
    const start = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(tick); };
    wake.current = () => { if (motion?.matches) start(); };
    motion?.addEventListener?.("change", start);
    const io = window.IntersectionObserver && new IntersectionObserver(([e]) => { const was = shown; shown = e.isIntersecting; if (shown && !was) start(); });
    io?.observe(el);
    const ro = window.ResizeObserver && new ResizeObserver(() => { if (motion?.matches) start(); });
    ro?.observe(el);
    start();
    return () => { cancelAnimationFrame(raf); io?.disconnect(); ro?.disconnect(); motion?.removeEventListener?.("change", start); wake.current = () => {}; };
  }, []);
  return <canvas ref={canvas} className="pack" aria-hidden="true" />;
}
