// Full-quality photos and videos people share after an activity.
//
// The files never touch this server: phones upload to and download from Cloudflare R2 through a
// small Worker (deploy/media-worker), because R2 doesn't charge for downloads. This server decides
// who may do what and hands out short-lived tickets signed with its own Ed25519 key; the Worker
// checks the signature against the public key it reads from /api/media/key. No storage secret
// lives here. Each file is deleted 1 day after it is uploaded (here, and by a bucket rule as backstop).
import { randomUUID, generateKeyPairSync, createPrivateKey, sign } from "node:crypto";
import { db, DomainError, getClubMembership } from "./db.js";
import { cleanPhone } from "./roster.js";
import { memberByPhone } from "./members-only.js";

export const KEEP_MS = 24 * 60 * 60 * 1000;            // each file lives 1 day from upload
export const UPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;   // uploads open from the start for 1 day
export const LIMITS = {
  photo: { max_bytes: 25 * 1024 * 1024, per_person: 30 },
  video: { max_bytes: 500 * 1024 * 1024, per_person: 5, max_seconds: 180 },
  per_activity_bytes: 3 * 1024 * 1024 * 1024,
  all_bytes: 300 * 1024 * 1024 * 1024                         // safety ceiling across every club
};
const PHOTO_TYPES = /^image\/(jpeg|png|heic|heif|webp|gif|avif)$/;
const VIDEO_TYPES = /^video\/(mp4|quicktime|webm|3gpp|x-m4v|mpeg)$/;
const TICKET_MS = 2 * 60 * 60 * 1000;
const VIEW_TICKET_MS = 3 * 60 * 60 * 1000;
const ADMIN_ROLES = ["owner", "admin"];
const nowIso = () => new Date().toISOString();

export const mediaBase = () => (process.env.MEDIA_BASE_URL || "https://paceup-media.privatepreview.workers.dev").replace(/\/$/, "");
export const mediaEnabled = () => process.env.MEDIA_DISABLED !== "1";

// ---------------------------------------------------------------- signing

let cachedKey = null;
function mediaKey() {
  if (cachedKey) return cachedKey;
  let row = db.prepare("SELECT value FROM app_settings WHERE key = 'media_key'").get();
  if (!row) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const value = JSON.stringify({
      private_pem: privateKey.export({ type: "pkcs8", format: "pem" }),
      public_raw: publicKey.export({ format: "jwk" }).x // base64url of the 32-byte key
    });
    db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('media_key', ?)").run(value);
    row = db.prepare("SELECT value FROM app_settings WHERE key = 'media_key'").get();
  }
  const parsed = JSON.parse(row.value);
  cachedKey = { privateKey: createPrivateKey(parsed.private_pem), publicRaw: parsed.public_raw };
  return cachedKey;
}
export const mediaPublicKey = () => mediaKey().publicRaw;

/** A ticket lets its holder do `ops` on the listed object keys until it expires. */
export function signTicket({ ops, keys, ttlMs = TICKET_MS, max = null, filename = null, stable = false }) {
  // Stable view tickets: the expiry snaps to a 3-hour grid, so the same photo keeps the same URL
  // between page refreshes (Ed25519 signatures are deterministic) and the browser cache works.
  const grid = 3 * 60 * 60 * 1000;
  const expMs = stable ? Math.ceil((Date.now() + ttlMs) / grid) * grid : Date.now() + ttlMs;
  const body = { o: ops, k: keys, e: Math.floor(expMs / 1000) };
  if (max) body.m = max;
  if (filename) body.f = filename;
  const payload = Buffer.from(JSON.stringify(body)).toString("base64url");
  const sig = sign(null, Buffer.from(payload), mediaKey().privateKey).toString("base64url");
  return `${payload}.${sig}`;
}

const objectKey = (m) => `media/${m.ride_id}/${m.id}`;
const thumbKey = (m) => `${objectKey(m)}.t.jpg`;
// Browsers that can't show HEIC (Chrome, Firefox, Android) get a 1600 px JPEG preview made on the uploader's device.
const needsView = (mime) => /^image\/hei[cf]$/.test(mime);
const viewKey = (m) => `${objectKey(m)}.v.jpg`;
const url = (key, ticket, extra = "") => `${mediaBase()}/o/${key}?t=${encodeURIComponent(ticket)}${extra}`;

// ---------------------------------------------------------------- who may add

function rideByCode(code) {
  return db.prepare("SELECT r.*, c.name AS club_name FROM rides r INNER JOIN clubs c ON c.id = r.club_id WHERE r.share_code = ?").get(code);
}
function goingRsvp(rideId, where, value) {
  return db.prepare(`SELECT rs.id, rs.user_id, rs.roster_id, COALESCE(u.name, ro.name, rs.participant_name) AS name
    FROM ride_rsvps rs LEFT JOIN users u ON u.id = rs.user_id LEFT JOIN club_roster ro ON ro.id = rs.roster_id
    WHERE rs.ride_id = ? AND rs.status = 'going' AND rs.${where} = ?`).get(rideId, value);
}
function rsvpById(id) {
  return db.prepare(`SELECT rs.id, rs.user_id, rs.roster_id, rs.status, COALESCE(u.name, ro.name, rs.participant_name) AS name
    FROM ride_rsvps rs LEFT JOIN users u ON u.id = rs.user_id LEFT JOIN club_roster ro ON ro.id = rs.roster_id WHERE rs.id = ?`).get(id);
}

/** The person adding photos from this phone / account, or null. { key, name, rsvp_id, user_id, admin } */
export function uploaderFor(ride, { userId, deviceHash }) {
  const membership = userId ? getClubMembership(ride.club_id, userId) : null;
  const admin = Boolean(membership && ADMIN_ROLES.includes(membership.role));
  let rsvp = userId && membership ? goingRsvp(ride.id, "user_id", userId) : null;
  if (!rsvp && deviceHash) rsvp = goingRsvp(ride.id, "device_hash", deviceHash);
  if (!rsvp && deviceHash) {
    const claimed = db.prepare("SELECT rsvp_id FROM ride_media_devices WHERE ride_id = ? AND device_hash = ?").get(ride.id, deviceHash);
    const row = claimed && rsvpById(claimed.rsvp_id);
    if (row?.status === "going") rsvp = row;
  }
  if (rsvp) return { key: `r:${rsvp.id}`, name: rsvp.name, rsvp_id: rsvp.id, user_id: rsvp.user_id || null, admin };
  if (admin) {
    const name = db.prepare("SELECT name FROM users WHERE id = ?").get(userId)?.name || "Admin";
    return { key: `u:${userId}`, name, rsvp_id: null, user_id: userId, admin };
  }
  return null;
}

/** Not recognised on this phone: their WhatsApp number must match someone on the going list. */
export function claimByPhone(code, { phone, deviceHash }) {
  const ride = rideByCode(code);
  if (!ride || ride.status !== "published") throw new DomainError(404, "Activity not found.");
  if (!deviceHash) throw new DomainError(400, "Your browser blocked cookies. Allow cookies and try again.");
  const mobile = cleanPhone(phone || "");
  if (!mobile) throw new DomainError(400, "That number doesn't look right. Try again with your WhatsApp number.");
  const person = memberByPhone(ride.club_id, mobile);
  let rsvp = null;
  if (person?.user_id) rsvp = goingRsvp(ride.id, "user_id", person.user_id);
  if (!rsvp && person?.roster_id) rsvp = goingRsvp(ride.id, "roster_id", person.roster_id);
  if (!rsvp) throw new DomainError(403, "That number isn't on the going list for this one.");
  db.prepare(`INSERT INTO ride_media_devices (ride_id, device_hash, rsvp_id, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (ride_id, device_hash) DO UPDATE SET rsvp_id = excluded.rsvp_id`).run(ride.id, deviceHash, rsvp.id, nowIso());
  return mediaView(ride, { deviceHash });
}

// ---------------------------------------------------------------- listing

function uploadsOpen(ride, now = Date.now()) {
  const start = new Date(ride.starts_at).getTime();
  return ride.status === "published" && now >= start && now < start + UPLOAD_WINDOW_MS;
}
const activeBytes = (where, value) => db.prepare(`SELECT COALESCE(SUM(size), 0) AS n FROM ride_media WHERE status != 'deleted' AND ${where} = ?`).get(value).n;
const allBytes = () => db.prepare("SELECT COALESCE(SUM(size), 0) AS n FROM ride_media WHERE status != 'deleted'").get().n;

/** What the Photos block shows. Anyone with the link can see and download. */
export function mediaView(ride, { userId = null, deviceHash = null } = {}) {
  if (!mediaEnabled() || ride.status !== "published") return null;
  const start = new Date(ride.starts_at).getTime();
  const now = Date.now();
  const items = db.prepare("SELECT * FROM ride_media WHERE ride_id = ? AND status = 'ready' AND expires_at > ? ORDER BY ready_at, rowid").all(ride.id, nowIso());
  if (now < start) return null;
  const me = uploaderFor(ride, { userId, deviceHash });
  const open = uploadsOpen(ride, now);
  if (!items.length && !open) return null;
  const view = (m) => {
    const keys = [objectKey(m), thumbKey(m), ...(needsView(m.mime) ? [viewKey(m)] : [])];
    const t = signTicket({ ops: ["get"], keys, ttlMs: VIEW_TICKET_MS, filename: m.filename, stable: true });
    return {
      id: m.id, kind: m.kind, by: m.uploader_name, mine: Boolean(me && me.key === m.uploader_key),
      can_delete: Boolean(me && (me.key === m.uploader_key || me.admin)),
      size: m.size, duration_s: m.duration_s, mime: m.mime, filename: m.filename, expires_at: m.expires_at,
      thumb_url: url(thumbKey(m), t), url: url(objectKey(m), t), view_url: needsView(m.mime) ? url(viewKey(m), t) : null, download_url: url(objectKey(m), t, "&dl=1")
    };
  };
  const paused = activeBytes("ride_id", ride.id) >= LIMITS.per_activity_bytes || allBytes() >= LIMITS.all_bytes;
  return {
    items: items.map(view),
    can_add: Boolean(open && me), uploads_open: open, paused: open && paused,
    me: me ? { name: me.name } : null,
    limits: { photo_mb: LIMITS.photo.max_bytes / 1048576, video_mb: LIMITS.video.max_bytes / 1048576, video_seconds: LIMITS.video.max_seconds }
  };
}

// ---------------------------------------------------------------- adding and removing

export function startUpload(code, { userId, deviceHash, kind, mime, size, filename, duration }) {
  return db.transaction(() => {
    const ride = rideByCode(code);
    if (!ride || ride.status !== "published") throw new DomainError(404, "Activity not found.");
    if (!uploadsOpen(ride)) throw new DomainError(409, "Adding photos is closed for this one.");
    const me = uploaderFor(ride, { userId, deviceHash });
    if (!me) throw new DomainError(403, "Only people who joined can add photos.", { step: "need_phone" });
    const rule = LIMITS[kind];
    const type = String(mime || "").toLowerCase();
    if (!(kind === "photo" ? PHOTO_TYPES : VIDEO_TYPES).test(type)) throw new DomainError(400, kind === "photo" ? "That photo type isn't supported." : "That video type isn't supported.");
    if (!(size > 0) || size > rule.max_bytes) {
      throw new DomainError(413, kind === "photo" ? `Photos can be up to ${rule.max_bytes / 1048576} MB.` : `Videos can be up to ${rule.max_bytes / 1048576} MB. Try a shorter clip or 1080p.`);
    }
    if (kind === "video" && duration != null && duration > rule.max_seconds + 1) throw new DomainError(413, "Videos can be up to 3 minutes. Try a shorter clip.");
    const mineCount = db.prepare("SELECT COUNT(*) AS n FROM ride_media WHERE ride_id = ? AND uploader_key = ? AND kind = ? AND status != 'deleted'").get(ride.id, me.key, kind).n;
    if (mineCount >= rule.per_person) throw new DomainError(409, kind === "photo" ? `You've added ${rule.per_person} photos, the most for one person.` : `You've added ${rule.per_person} videos, the most for one person.`);
    if (activeBytes("ride_id", ride.id) + size > LIMITS.per_activity_bytes) throw new DomainError(409, "This one is full of photos already. 🙂");
    if (allBytes() + size > LIMITS.all_bytes) throw new DomainError(503, "Uploads are paused for now. Try again later.");
    const now = Date.now();
    const m = {
      id: randomUUID(), ride_id: ride.id, kind, mime: type, size: Math.round(size),
      filename: cleanFilename(filename, kind, type), duration_s: duration != null ? Math.round(duration) : null
    };
    db.prepare(`INSERT INTO ride_media (id, ride_id, kind, mime, filename, size, duration_s, uploader_key, uploader_name, rsvp_id, user_id, device_hash, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(m.id, m.ride_id, kind, m.mime, m.filename, m.size, m.duration_s, me.key, me.name, me.rsvp_id, me.user_id, deviceHash || null, nowIso(), new Date(now + KEEP_MS).toISOString());
    const ticket = signTicket({ ops: ["put", "mpu"], keys: [objectKey(m), thumbKey(m), viewKey(m)], max: m.size });
    return { id: m.id, base: mediaBase(), key: objectKey(m), thumb_key: thumbKey(m), view_key: viewKey(m), ticket };
  }).immediate();
}

function cleanFilename(name, kind, mime) {
  const ext = { "image/jpeg": "jpg", "image/png": "png", "image/heic": "heic", "image/heif": "heif", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif",
    "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/3gpp": "3gp", "video/x-m4v": "m4v", "video/mpeg": "mpg" }[mime] || (kind === "photo" ? "jpg" : "mp4");
  let base = String(name || "").replace(/\.[^.]*$/, "").normalize("NFKC").replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 60);
  if (!base) base = kind === "photo" ? "photo" : "video";
  return `${base}.${ext}`;
}

/** Talks to the Worker from here (sizes and deletes). Replaced in tests. */
export const storage = {
  async head(key) {
    const t = signTicket({ ops: ["head"], keys: [key], ttlMs: 5 * 60 * 1000 });
    const res = await fetch(url(key, t), { method: "HEAD" });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`media head ${res.status}`);
    return Number(res.headers.get("content-length"));
  },
  async remove(keys) {
    const t = signTicket({ ops: ["del"], keys, ttlMs: 5 * 60 * 1000 });
    for (const key of keys) {
      const res = await fetch(url(key, t), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(`media delete ${res.status}`);
    }
  }
};

/** The phone says the upload finished: check the file really is there and no bigger than promised. */
export async function finishUpload(code, id, { userId, deviceHash }) {
  const ride = rideByCode(code);
  const m = ride && db.prepare("SELECT * FROM ride_media WHERE id = ? AND ride_id = ?").get(id, ride.id);
  if (!m || m.status === "deleted") throw new DomainError(404, "Not found.");
  const me = uploaderFor(ride, { userId, deviceHash });
  if (!me || me.key !== m.uploader_key) throw new DomainError(403, "Not yours.");
  if (m.status === "ready") return mediaView(ride, { userId, deviceHash });
  const size = await storage.head(objectKey(m));
  if (size == null) throw new DomainError(409, "That upload didn't finish. Try again.");
  if (size > m.size) {
    db.prepare("UPDATE ride_media SET status = 'deleted' WHERE id = ?").run(m.id);
    throw new DomainError(413, "That file was bigger than it said.");
  }
  db.prepare("UPDATE ride_media SET status = 'ready', size = ?, ready_at = ? WHERE id = ? AND status = 'pending'").run(size, nowIso(), m.id);
  return mediaView(ride, { userId, deviceHash });
}

export function removeMedia(code, id, { userId, deviceHash }) {
  const ride = rideByCode(code);
  const m = ride && db.prepare("SELECT * FROM ride_media WHERE id = ? AND ride_id = ? AND status != 'deleted'").get(id, ride.id);
  if (!m) throw new DomainError(404, "Not found.");
  const me = uploaderFor(ride, { userId, deviceHash });
  if (!me || (me.key !== m.uploader_key && !me.admin)) throw new DomainError(403, "Only the person who added it, or a club admin, can delete it.");
  db.prepare("UPDATE ride_media SET status = 'deleted' WHERE id = ?").run(m.id);
  return mediaView(ride, { userId, deviceHash });
}

/**
 * Hourly: files past their 1 day, deleted ones, and uploads abandoned for a day are removed from storage,
 * then forgotten. A file that can't be removed now is tried again next time.
 */
export async function purgeMedia(now = Date.now()) {
  const rows = db.prepare(`SELECT * FROM ride_media WHERE status = 'deleted' OR expires_at <= ? OR (status = 'pending' AND created_at <= ?) LIMIT 500`)
    .all(new Date(now).toISOString(), new Date(now - 24 * 60 * 60 * 1000).toISOString());
  let removed = 0;
  for (const m of rows) {
    try { await storage.remove([objectKey(m), thumbKey(m), viewKey(m)]); db.prepare("DELETE FROM ride_media WHERE id = ?").run(m.id); removed++; }
    catch { db.prepare("UPDATE ride_media SET status = 'deleted' WHERE id = ?").run(m.id); }
  }
  return removed;
}
