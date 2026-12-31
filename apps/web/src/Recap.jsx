// The recap card: after an activity, one picture the club can share ("22 of us. 21 km each.").
// The phone draws it, so nothing is stored unless the admin posts it in the group.
import { useEffect, useRef, useState } from "react";
import { drawPack, skyAt } from "./Pack.jsx";
import { Page } from "./Shell.jsx";
import { api } from "./Rides.jsx";

const W = 1080, H = 1920;
const day = (iso) => new Date(iso).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });

/** The two headline lines, and the line under them. */
export function recapLines(ride) {
  const { came, km } = ride.recap;
  const lines = [came === 1 ? "One of us." : `${came} of us.`];
  // "each" only when everyone started together, so the total is true.
  if (ride.distance_km) lines.push(km && came > 1 ? `${ride.distance_km} km each.` : `${ride.distance_km} km.`);
  return { lines, total: km && came > 1 ? `${km.toLocaleString("en-IN")} km together` : null };
}

function wrap(ctx, text, width, max) {
  const out = [];
  let line = "";
  for (const word of String(text).split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > width) { out.push(line); line = word; } else line = next;
  }
  out.push(line);
  if (out.length > max) { out.length = max; out[max - 1] = `${out[max - 1].replace(/.{1,2}$/, "")}…`; }
  return out;
}

async function drawRecap(ride) {
  const face = '"Archivo Variable", "Helvetica Neue", Arial, sans-serif';
  await Promise.all(["800 120px", "700 46px", "500 42px"].map((f) => document.fonts?.load(`${f} "Archivo Variable"`).catch(() => {})));
  const canvas = document.createElement("canvas"); canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d"), k = W / 390;
  ctx.scale(k, k);
  drawPack(ctx, W / k, H / k, { people: ride.recap.came, joined: 0, sky: skyAt(ride.starts_at), sunX: 0.62, horizon: 0.5 });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const shade = (y0, y1, a0, a1) => { const g = ctx.createLinearGradient(0, y0, 0, y1); g.addColorStop(0, `rgba(4,20,27,${a0})`); g.addColorStop(1, `rgba(4,20,27,${a1})`); ctx.fillStyle = g; ctx.fillRect(0, y0, W, y1 - y0); };
  shade(0, H * 0.5, 0.62, 0); shade(H * 0.72, H, 0, 0.88);
  const { lines, total } = recapLines(ride), x = 84;
  // Status trims the edges on some phones: keep words well inside.
  ctx.textBaseline = "alphabetic"; ctx.fillStyle = "#fff";
  ctx.font = `700 46px ${face}`;
  ctx.fillText(wrap(ctx, ride.club.name, W - 2 * x, 1)[0], x, 250);
  let size = 148;
  ctx.font = `800 ${size}px ${face}`;
  const widest = Math.max(...lines.map((l) => ctx.measureText(l).width));
  if (widest > W - 2 * x) { size = Math.floor(size * (W - 2 * x) / widest); ctx.font = `800 ${size}px ${face}`; }
  if ("letterSpacing" in ctx) ctx.letterSpacing = "-3px";
  lines.forEach((l, i) => ctx.fillText(l, x, 430 + i * size * 1.06));
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  let y = H - 420;
  if (total) { ctx.font = `700 46px ${face}`; ctx.fillText(total, x, y); y += 68; }
  ctx.font = `500 42px ${face}`;
  for (const l of wrap(ctx, ride.title, W - 2 * x, 2)) { ctx.fillText(l, x, y); y += 56; }
  ctx.fillText(day(ride.starts_at), x, y);
  ctx.fillStyle = "#ff7a45"; ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, H - 200, 64, 64, 20); else ctx.rect(x, H - 200, 64, 64);
  ctx.fill();
  ctx.fillStyle = "#210c03"; ctx.font = `800 40px ${face}`; ctx.textAlign = "center"; ctx.fillText("P", x + 32, H - 154);
  ctx.textAlign = "left"; ctx.fillStyle = "#fff"; ctx.font = `700 42px ${face}`; ctx.fillText("getpaceup.com", x + 84, H - 153);
  const blob = await new Promise((ok) => canvas.toBlob(ok, "image/jpeg", 0.9));
  if (!blob) throw new Error("Couldn't draw the picture on this phone.");
  return blob;
}

export function RecapPage({ ride, onClose }) {
  const [pic, setPic] = useState(null); // { file, url }
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [posted, setPosted] = useState(false);
  const blob = useRef(null);
  useEffect(() => {
    let url = "", gone = false;
    drawRecap(ride).then((b) => {
      if (gone) return;
      blob.current = b; url = URL.createObjectURL(b);
      setPic({ file: new File([b], "paceup-recap.jpg", { type: "image/jpeg" }), url });
    }).catch((err) => setError(err.message));
    window.scrollTo(0, 0);
    return () => { gone = true; if (url) URL.revokeObjectURL(url); };
  }, [ride.id, ride.recap.came]);

  async function share() {
    setNote(""); setError("");
    if (navigator.canShare?.({ files: [pic.file] })) {
      try { await navigator.share({ files: [pic.file] }); return; }
      catch (err) { if (err.name === "AbortError") return; }
    }
    const a = document.createElement("a"); a.href = pic.url; a.download = pic.file.name; a.click();
    setNote("Saved to your device.");
  }
  async function post() {
    setBusy(true); setError(""); setNote("");
    try {
      let poster_id = null;
      try { // Photo storage may be off; the recap then goes out as words.
        const start = await api(`/api/clubs/${ride.club.id}/posters`, { method: "POST", body: JSON.stringify({ size: blob.current.size }) });
        const put = await fetch(`${start.base}/o/${start.key}?t=${encodeURIComponent(start.ticket)}`, { method: "PUT", headers: { "Content-Type": "image/jpeg" }, body: blob.current });
        if (put.ok) { await api(`/api/clubs/${ride.club.id}/posters/${start.id}/done`, { method: "POST" }); poster_id = start.id; }
      } catch { /* words only */ }
      await api(`/api/clubs/${ride.club.id}/rides/${ride.id}/recap`, { method: "POST", body: JSON.stringify({ poster_id }) });
      setPosted(true); setNote("On its way to the group.");
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }
  const { lines } = recapLines(ride);
  return (
    <Page className="recap" name={ride.club.name} art={{ people: ride.recap.came, sky: skyAt(ride.starts_at) }} right={<button type="button" className="secondary-button small-button" onClick={onClose}>Close</button>}>
      <div className="moment">
        <div className="hero"><h1>That's a wrap.</h1></div>
        <section className="glass">
          {pic ? <div className="recap-shot"><img className="recap-pic" src={pic.url} alt={`${lines.join(" ")} ${ride.title}, ${day(ride.starts_at)}`} /></div> : !error && <p className="empty-state">Drawing your card…</p>}
          {error && <p className="error" role="alert">{error}</p>}
          {note && <p className="success-note" role="status">{note}</p>}
          <button type="button" className="primary-button" disabled={!pic} onClick={share}>Share the picture</button>
          {!posted && <button type="button" className="secondary-button" disabled={!pic || busy} onClick={post}>{busy ? "Posting…" : "Post in the group"}</button>}
        </section>
      </div>
    </Page>
  );
}
