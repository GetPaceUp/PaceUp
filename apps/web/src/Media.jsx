import { useEffect, useRef, useState } from "react";
import { api } from "./Rides.jsx";

// Photos and videos people share after an activity. Files go straight between the phone and the
// storage Worker (signed tickets from our server), at full quality; each is deleted 1 day after upload.

const PART = 32 * 1024 * 1024;       // multipart chunk for big videos
const SINGLE_MAX = 90 * 1024 * 1024; // one request per file up to this size
const ZIP_MAX = 800 * 1024 * 1024;   // bigger selections download one by one instead of as a zip

function put(url, body, type, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    if (type) xhr.setRequestHeader("Content-Type", type);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded);
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve(xhr.responseText ? JSON.parse(xhr.responseText) : {}) : reject(new Error(xhr.responseText || `Upload failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error("The connection dropped. Try again."));
    xhr.send(body);
  });
}
const withTicket = (base, route, key, ticket, query = "") => `${base}/${route}/${key}?t=${encodeURIComponent(ticket)}${query}`;

const isHeic = (file) => /^image\/hei[cf]$/i.test(file.type) || /\.(heic|heif)$/i.test(file.name);
const jpeg = (canvas, q) => new Promise((ok) => canvas.toBlob(ok, "image/jpeg", q));
function drawn(src, w, h, longEdge) {
  const scale = Math.min(1, longEdge / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale)); canvas.height = Math.max(1, Math.round(h * scale));
  canvas.getContext("2d").drawImage(src, 0, 0, canvas.width, canvas.height);
  return canvas;
}
/**
 * Small previews made on the uploader's device, so the grid loads fast and any browser can show the photo.
 * Returns { thumb, view } (Blobs or null). Only HEIC photos get a larger "view" JPEG: Chrome, Firefox and Android
 * can't open the original, so the full-size view uses it (the download is always the untouched original).
 */
async function makePreviews(file, kind) {
  try {
    if (kind === "photo") {
      let bmp = null;
      try { bmp = await createImageBitmap(file); } catch {}
      if (!bmp && isHeic(file)) {
        // This browser can't read HEIC: convert on the device (the converter is only downloaded when needed).
        const { heicTo } = await import("heic-to");
        const jpg = await heicTo({ blob: file, type: "image/jpeg", quality: 0.9 });
        bmp = await createImageBitmap(jpg);
      }
      if (!bmp) return { thumb: null, view: null };
      const thumb = await jpeg(drawn(bmp, bmp.width, bmp.height, 480), 0.78);
      let view = null;
      if (isHeic(file)) {
        const big = drawn(bmp, bmp.width, bmp.height, 1600);
        view = await jpeg(big, 0.82);
        if (view && view.size > 3.5 * 1024 * 1024) view = await jpeg(big, 0.6);
      }
      bmp.close?.();
      return { thumb, view };
    }
    const url = URL.createObjectURL(file);
    try {
      const v = document.createElement("video");
      v.muted = true; v.playsInline = true; v.preload = "auto"; v.src = url;
      await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = no; setTimeout(no, 8000); });
      try { v.currentTime = Math.min(1, (v.duration || 1) / 2); await new Promise((ok) => { v.onseeked = ok; setTimeout(ok, 2000); }); } catch {}
      return { thumb: await jpeg(drawn(v, v.videoWidth, v.videoHeight, 480), 0.78), view: null };
    } finally { URL.revokeObjectURL(url); }
  } catch { return { thumb: null, view: null }; }
}
function videoLength(file) {
  return new Promise((ok) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "metadata";
    v.onloadedmetadata = () => { const d = v.duration; URL.revokeObjectURL(url); ok(Number.isFinite(d) ? Math.round(d) : null); };
    v.onerror = () => { URL.revokeObjectURL(url); ok(null); };
    v.src = url;
    setTimeout(() => ok(null), 6000);
  });
}
const kindOf = (file) => (file.type.startsWith("video/") ? "video" : file.type.startsWith("image/") ? "photo" : null);
const clock = (s) => (s == null ? "" : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);

async function uploadOne(code, file, onProgress) {
  const kind = kindOf(file);
  if (!kind) throw new Error("That file type isn't supported.");
  const duration = kind === "video" ? await videoLength(file) : null;
  const start = await api(`/api/r/${code}/media`, { method: "POST", body: JSON.stringify({ kind, mime: file.type, size: file.size, filename: file.name, duration }) });
  const { id, base, key, thumb_key: thumbKey, view_key: viewKey, ticket } = start;
  if (file.size <= SINGLE_MAX) await put(withTicket(base, "o", key, ticket), file, file.type, onProgress);
  else {
    const created = await fetch(withTicket(base, "m", key, ticket, "&a=create"), { method: "POST", headers: { "Content-Type": file.type } });
    if (!created.ok) throw new Error("Couldn't start the upload. Try again.");
    const { uploadId } = await created.json();
    const parts = [];
    let done = 0;
    for (let n = 1, at = 0; at < file.size; n++, at += PART) {
      const chunk = file.slice(at, at + PART);
      const part = await put(withTicket(base, "m", key, ticket, `&u=${uploadId}&n=${n}`), chunk, null, (loaded) => onProgress?.(done + loaded));
      done += chunk.size;
      parts.push(part);
    }
    const fin = await fetch(withTicket(base, "m", key, ticket, `&a=done&u=${uploadId}`), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ parts }) });
    if (!fin.ok) throw new Error("That upload didn't finish. Try again.");
  }
  const { thumb, view } = await makePreviews(file, kind);
  if (thumb) { try { await put(withTicket(base, "o", thumbKey, ticket), thumb, "image/jpeg"); } catch {} }
  if (view) { try { await put(withTicket(base, "o", viewKey, ticket), view, "image/jpeg"); } catch {} }
  return (await api(`/api/r/${code}/media/${id}/done`, { method: "POST" })).media;
}

// ---- downloads

async function saveBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
async function crc32(blob) {
  let c = 0xffffffff;
  for (let at = 0; at < blob.size; at += 8 * 1024 * 1024) {
    const buf = new Uint8Array(await blob.slice(at, at + 8 * 1024 * 1024).arrayBuffer());
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}
/** A zip with no compression: photos and videos are already compressed, and the originals stay byte for byte. */
async function zipBlobs(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  let offset = 0;
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const { name, blob } of files) {
    const nameBytes = enc.encode(name), crc = await crc32(blob), size = blob.size;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); local.setUint16(8, 0, true);
    local.setUint16(10, time, true); local.setUint16(12, date, true); local.setUint32(14, crc, true); local.setUint32(18, size, true); local.setUint32(22, size, true);
    local.setUint16(26, nameBytes.length, true); local.setUint16(28, 0, true);
    parts.push(local.buffer, nameBytes, blob);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(4, 20, true); cen.setUint16(6, 20, true); cen.setUint16(8, 0x0800, true); cen.setUint16(10, 0, true);
    cen.setUint16(12, time, true); cen.setUint16(14, date, true); cen.setUint32(16, crc, true); cen.setUint32(20, size, true); cen.setUint32(24, size, true);
    cen.setUint16(28, nameBytes.length, true); cen.setUint32(42, offset, true);
    central.push(cen.buffer, nameBytes);
    offset += 30 + nameBytes.length + size;
  }
  const cenSize = central.reduce((n, p) => n + (p.byteLength ?? p.length), 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cenSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
}
const uniqueNames = (items) => { const seen = new Map(); return items.map((m) => { const n = seen.get(m.filename) || 0; seen.set(m.filename, n + 1); return n ? m.filename.replace(/(\.[^.]+)$/, ` (${n + 1})$1`) : m.filename; }); };

/** Phones: the share sheet saves straight into the gallery. Computers: a zip (or one file). */
async function downloadItems(items, title) {
  const names = uniqueNames(items);
  const total = items.reduce((n, m) => n + m.size, 0);
  const blobs = [];
  for (let i = 0; i < items.length; i++) {
    const res = await fetch(items[i].url, { cache: "no-store" }); // the <img> copy in the cache has no CORS headers
    if (!res.ok) throw new Error("A link expired. Reload the page and try again.");
    blobs.push({ name: names[i], blob: await res.blob() });
  }
  const files = blobs.map((b, i) => new File([b.blob], b.name, { type: items[i].mime }));
  const phone = /iPhone|iPad|Android/i.test(navigator.userAgent);
  if (phone && navigator.canShare?.({ files })) {
    try { await navigator.share({ files, title }); return; } catch (error) { if (error.name === "AbortError") return; }
  }
  if (items.length === 1) return saveBlob(blobs[0].blob, names[0]);
  if (total <= ZIP_MAX) return saveBlob(await zipBlobs(blobs), `${title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim() || "photos"}.zip`);
  for (const b of blobs) { await saveBlob(b.blob, b.name); await new Promise((ok) => setTimeout(ok, 400)); }
}

// ---- the block on the activity page

/** The grid picture. If there's no preview (or the browser can't show it) a plain tile stands in, so it is never a broken image. */
function Thumb({ m }) {
  const [state, setState] = useState("thumb"); // thumb -> full (photos the browser can show) -> none
  if (state === "none") return <span className="no-preview">{m.kind === "video" ? "🎞️" : "🖼️"}</span>;
  return <img src={state === "full" ? m.url : m.thumb_url} alt="" loading="lazy" onError={() => setState(state === "thumb" && m.kind === "photo" && !m.view_url ? "full" : "none")} />;
}

function Viewer({ items, index, onClose, onIndex, onDelete, onDownload, busy }) {
  const m = items[index];
  const [brokenId, setBroken] = useState(null);
  const broken = m && brokenId === m.id;
  useEffect(() => {
    const key = (e) => { if (e.key === "Escape") onClose(); if (e.key === "ArrowRight" && index < items.length - 1) onIndex(index + 1); if (e.key === "ArrowLeft" && index > 0) onIndex(index - 1); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [index, items.length]);
  // Swipe left/right to move through the album: the picture follows the finger, then slides to the next one.
  const touch = useRef(null);
  const [drag, setDrag] = useState(0);
  const [slide, setSlide] = useState(null); // "l" | "r": entry animation after a swipe
  useEffect(() => { setDrag(0); }, [index]);
  function onTouchStart(e) {
    if (e.touches.length !== 1) { touch.current = null; return; }
    const t = e.touches[0];
    if (e.target.tagName === "VIDEO") { const r = e.target.getBoundingClientRect(); if (t.clientY > r.bottom - 64) { touch.current = null; return; } } // leave the video controls alone
    touch.current = { x: t.clientX, y: t.clientY, locked: null };
  }
  function onTouchMove(e) {
    const s = touch.current; if (!s) return;
    const t = e.touches[0]; const dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (s.locked === null && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) s.locked = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
    if (s.locked !== "x") return;
    const atEdge = (dx > 0 && index === 0) || (dx < 0 && index === items.length - 1);
    setDrag(atEdge ? dx / 4 : dx);
  }
  function onTouchEnd() {
    const s = touch.current; touch.current = null;
    if (!s || s.locked !== "x") { setDrag(0); return; }
    const w = window.innerWidth || 360;
    if (drag < -Math.min(70, w / 4) && index < items.length - 1) { setSlide("r"); onIndex(index + 1); }
    else if (drag > Math.min(70, w / 4) && index > 0) { setSlide("l"); onIndex(index - 1); }
    else setDrag(0);
  }
  if (!m) return null;
  return (
    <div className="media-viewer" role="dialog" aria-label="Photo">
      <header>
        <button type="button" className="text-button" onClick={onClose} aria-label="Close">✕</button>
        <b>{m.by} · {index + 1} of {items.length}</b>
        <span className="media-nav">
          <button type="button" className="text-button" disabled={index === 0} onClick={() => onIndex(index - 1)} aria-label="Previous">‹</button>
          <button type="button" className="text-button" disabled={index === items.length - 1} onClick={() => onIndex(index + 1)} aria-label="Next">›</button>
        </span>
      </header>
      <div className="media-pic" onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchEnd}>
        <div key={m.id} className={`media-slide${drag ? " dragging" : ""}${!drag && slide ? ` in-${slide}` : ""}`} style={drag ? { transform: `translateX(${drag}px)` } : undefined}>
        {broken
          ? <p className="media-broken">Can't show this {m.kind} here.<br />Download it to open it on your device.</p>
          : m.kind === "video"
            ? <video key={m.id} src={m.url} poster={m.thumb_url} controls playsInline autoPlay onError={() => setBroken(m.id)} />
            : <img key={m.id} src={m.view_url || m.url} alt="" draggable={false} onError={() => setBroken(m.id)} />}
        </div>
      </div>
      <footer>
        <button type="button" disabled={busy} onClick={() => onDownload([m])}>{busy ? "Saving…" : "Download"}</button>
        {m.can_delete && <button type="button" className="secondary-button" disabled={busy} onClick={() => onDelete(m)}>Delete</button>}
      </footer>
    </div>
  );
}

function ClaimBox({ code, onClaimed }) {
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState("+91 ");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault(); setBusy(true); setError("");
    try { onClaimed((await api(`/api/r/${code}/media/claim`, { method: "POST", body: JSON.stringify({ phone }) })).media); }
    catch (err) { setError(err.message); } finally { setBusy(false); }
  }
  if (!open) return <p className="panel-copy" style={{ margin: 0 }}>Joined this one? <button type="button" className="text-button" onClick={() => setOpen(true)}>Add yours</button></p>;
  return (
    <form className="join-box" onSubmit={submit}>
      <label htmlFor="media-phone" className="field-label">Your WhatsApp number</label>
      <input id="media-phone" type="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="+91 98765 43210" maxLength={20} required autoFocus />
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" className="primary-button" disabled={busy}>{busy ? "One sec…" : "Continue"}</button>
    </form>
  );
}

export function MediaBlock({ code, title, initial, peek = false, page = false }) {
  const [media, setMedia] = useState(initial);
  const [uploads, setUploads] = useState([]); // [{ name, done, total, error }]
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState(new Set());
  const [viewing, setViewing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const input = useRef(null);
  useEffect(() => { setMedia(initial); }, [initial]);
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === "visible" && !uploads.some((u) => !u.error && u.done < u.total)) api(`/api/r/${code}/media`).then((d) => setMedia(d.media)).catch(() => {}); }, 30000);
    return () => clearInterval(t);
  }, [code, uploads]);
  if (!media) return null;
  const items = media.items;
  if (peek) {
    const href = `/r/${code}/photos`;
    return (
      <div className="photos">
        <div className="photos-head"><h3>📸 Photos &amp; videos</h3></div>
        {items.length > 0 && <a className="photo-grid" href={href} aria-label="Open photos page">
          {items.slice(0, 3).map((m) => <span key={m.id} className="ph"><Thumb m={m} />{m.kind === "video" && <span className="vid">▶ {clock(m.duration_s)}</span>}</span>)}
        </a>}
        <a className={`big-button button-link ${items.length ? "secondary-button" : "primary-button"}`} href={href}>{items.length ? `Open photos page (${items.length})` : media.can_add ? "Add photos or videos" : "Open photos page"}</a>
      </div>
    );
  }
  const uploading = uploads.some((u) => !u.error && u.done < u.total);

  async function add(fileList) {
    const files = [...fileList];
    if (!files.length) return;
    setNote("");
    const rows = files.map((f) => ({ name: f.name, done: 0, total: f.size, error: "" }));
    setUploads(rows);
    let added = 0;
    for (let i = 0; i < files.length; i++) {
      try {
        const next = await uploadOne(code, files[i], (loaded) => { rows[i] = { ...rows[i], done: loaded }; setUploads([...rows]); });
        rows[i] = { ...rows[i], done: rows[i].total }; added++;
        setMedia(next);
      } catch (err) { rows[i] = { ...rows[i], error: err.message }; }
      setUploads([...rows]);
    }
    if (input.current) input.current.value = "";
    const failed = rows.filter((r) => r.error);
    setNote(failed.length ? failed[0].error : `${added} added ✓`);
    if (!failed.length) setUploads([]);
  }
  async function remove(m) {
    setBusy(true);
    try { const d = await api(`/api/r/${code}/media/${m.id}`, { method: "DELETE" }); setMedia(d.media); setViewing(null); }
    catch (err) { setNote(err.message); } finally { setBusy(false); }
  }
  async function download(list) {
    setBusy(true); setNote("");
    try { await downloadItems(list, title); } catch (err) { setNote(err.message); } finally { setBusy(false); }
  }
  const toggle = (id) => setPicked((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const chosen = items.filter((m) => picked.has(m.id));

  return (
    <div className={page ? "photos photos-page" : "photos"}>
      <div className="photos-head">
        {page ? <span /> : <h3>📸 Photos &amp; videos</h3>}
        {items.length > 0 && (selecting
          ? <button type="button" className="text-button strong" onClick={() => { setSelecting(false); setPicked(new Set()); }}>Cancel</button>
          : <button type="button" className="text-button strong" onClick={() => setSelecting(true)}>Select</button>)}
      </div>
      {selecting ? <p className="panel-copy" style={{ margin: 0 }}>Tap the ones you want.</p> : <p className="panel-copy" style={{ margin: 0 }}>Full quality · gone in 1 day</p>}
      {note && <p className={uploads.some((u) => u.error) ? "error" : "success-note"} role="status">{note}</p>}

      {!selecting && media.paused && <p className="panel-copy">Uploads are paused for now. Try again later.</p>}
      {!selecting && media.can_add && !media.paused && <>
        <input ref={input} type="file" accept="image/*,video/*" multiple hidden onChange={(e) => add(e.target.files)} />
        {uploading
          ? <div className="media-progress">
              <p className="panel-copy" style={{ margin: "0 0 6px" }}>Uploading {uploads.filter((u) => u.done >= u.total).length + 1} of {uploads.length}…</p>
              <div className="prog"><i style={{ width: `${Math.round((uploads.reduce((n, u) => n + Math.min(u.done, u.total), 0) / Math.max(1, uploads.reduce((n, u) => n + u.total, 0))) * 100)}%` }} /></div>
            </div>
          : <button type="button" className="big-button" onClick={() => input.current?.click()}>Add photos or videos</button>}
      </>}
      {!selecting && !media.can_add && media.uploads_open && !media.paused && <ClaimBox code={code} onClaimed={setMedia} />}

      {items.length > 0 && <div className="photo-grid">
        {items.map((m, i) => (
          <button type="button" key={m.id} className={`ph${picked.has(m.id) ? " on" : ""}`} onClick={() => (selecting ? toggle(m.id) : setViewing(i))} aria-label={`${m.kind} by ${m.by}`}>
            <Thumb m={m} />
            {m.kind === "video" && <span className="vid">▶ {clock(m.duration_s)}</span>}
            {selecting && <span className="tick">{picked.has(m.id) ? "✓" : ""}</span>}
            <span className="who">{m.by}{m.mine ? " · you" : ""}</span>
          </button>
        ))}
      </div>}
      {items.length > 0 && (selecting
        ? <button type="button" className="big-button" disabled={!chosen.length || busy} onClick={() => download(chosen)}>{busy ? "Saving…" : chosen.length ? `Download ${chosen.length}` : "Pick some to download"}</button>
        : <button type="button" className="secondary-button" disabled={busy} onClick={() => download(items)}>{busy ? "Saving…" : `Download all (${items.length})`}</button>)}
      {viewing != null && <Viewer items={items} index={Math.min(viewing, items.length - 1)} onClose={() => setViewing(null)} onIndex={setViewing} onDelete={remove} onDownload={download} busy={busy} />}
    </div>
  );
}

/** The photos page people land on from the WhatsApp message: just upload and view, no scrolling past the activity. */
export function PhotosPage({ code }) {
  const [ride, setRide] = useState(null);
  const [state, setState] = useState("loading");
  useEffect(() => {
    api(`/api/r/${code}`).then((d) => { setRide(d.ride); setState("ready"); }).catch((err) => setState(err.status === 404 ? "missing" : "error"));
  }, [code]);
  const when = ride && new Date(ride.starts_at).toLocaleDateString(undefined, { day: "numeric", month: "short" }).toUpperCase();
  return (
    <main className="page-shell ride-shell">
      <nav className="topbar"><a className="wordmark" href="/" aria-label="PaceUp home"><span className="mark">P</span> paceup</a><span className="topbar-note">{ride?.club?.name?.toUpperCase() || ""}</span></nav>
      <section className="workspace ride-card">
        {state === "loading" && <p className="panel-copy">Loading…</p>}
        {state === "missing" && <p className="panel-copy">We couldn't find that activity.</p>}
        {state === "error" && <p className="panel-copy">Couldn't load this. Try again in a moment.</p>}
        {state === "ready" && <>
          <p className="eyebrow">{ride.title.toUpperCase()} · {when}</p>
          <h1 className="photos-title">📸 Photos &amp; videos</h1>
          {ride.media
            ? <MediaBlock code={code} title={ride.title} initial={ride.media} page />
            : <p className="panel-copy">Photos open once the activity starts.</p>}
          <a className="back-link" href={`/r/${code}`}>← Back to the activity</a>
        </>}
      </section>
    </main>
  );
}
