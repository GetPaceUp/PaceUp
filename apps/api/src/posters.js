// Optional poster for an activity: one small JPEG (the phone shrinks it to about 1280 px before uploading),
// kept in the same R2 bucket as the photos, through the same Worker and signed tickets (media.js).
// It is the picture of the activity page and of every WhatsApp post for the activity, and is deleted
// 2 days after the activity starts (an activity has no end time).
import { randomUUID } from "node:crypto";
import { db, DomainError } from "./db.js";
import { signTicket, storage, mediaBase, mediaEnabled } from "./media.js";

export const POSTER_MAX_BYTES = 3 * 1024 * 1024;
export const POSTER_KEEP_MS = 2 * 24 * 60 * 60 * 1000;
const ADMIN_ROLES = ["owner", "admin"];
const nowIso = () => new Date().toISOString();

// The Worker only serves keys shaped media/<uuid>/<uuid>: the club id and the poster id fit that.
const keyOf = (clubId, posterId) => `media/${clubId}/${posterId}`;
const expired = (ride, now = Date.now()) => new Date(ride.starts_at).getTime() + POSTER_KEEP_MS <= now;

/** Signed address of the poster for the page, or null. */
export function posterUrl(ride) {
  if (!mediaEnabled() || !ride.poster_id || expired(ride)) return null;
  const key = keyOf(ride.club_id, ride.poster_id);
  const t = signTicket({ ops: ["get"], keys: [key], ttlMs: 3 * 60 * 60 * 1000, stable: true });
  return `${mediaBase()}/o/${key}?t=${encodeURIComponent(t)}`;
}

/** A poster id sent with a form must be a finished upload of this club's. Blank means no poster. */
export function checkPoster(clubId, posterId) {
  if (!posterId) return null;
  const row = db.prepare("SELECT 1 FROM posters WHERE id = ? AND club_id = ? AND status = 'ready'").get(posterId, clubId);
  if (!row) throw new DomainError(400, "That poster didn't finish uploading. Try adding it again.");
  return posterId;
}

/** An uploaded picture's bytes, or null. */
export async function fetchPicture(clubId, posterId) {
  if (!mediaEnabled() || !posterId) return null;
  const key = keyOf(clubId, posterId);
  const t = signTicket({ ops: ["get"], keys: [key], ttlMs: 5 * 60 * 1000 });
  const res = await fetch(`${mediaBase()}/o/${key}?t=${encodeURIComponent(t)}`);
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.length && buf.length <= POSTER_MAX_BYTES ? buf : null;
}

/** The poster's bytes for a WhatsApp post, or null (the post then goes out as text). */
export const fetchPoster = async (ride) => (posterUrl(ride) ? fetchPicture(ride.club_id, ride.poster_id) : null);

export function registerPosterRoutes(app, { requireClubRole }) {
  const id = { type: "string", pattern: "^[0-9a-fA-F-]{36}$" };
  const domain = (reply, error) => {
    if (error instanceof DomainError) return reply.code(error.status).send({ error: error.message });
    throw error;
  };
  const guard = [app.authenticate, requireClubRole(ADMIN_ROLES)];
  app.post("/api/clubs/:clubId/posters", {
    schema: { params: { type: "object", properties: { clubId: id }, required: ["clubId"] }, body: { type: "object", properties: { size: { type: "integer", minimum: 1 } }, required: ["size"] } },
    preHandler: guard, config: { rateLimit: { max: 60, timeWindow: "1 hour" } }
  }, async (request, reply) => {
    try {
      if (!mediaEnabled()) throw new DomainError(503, "Posters are paused for now.");
      if (request.body.size > POSTER_MAX_BYTES) throw new DomainError(413, "That poster is too big. Try another image.");
      const posterId = randomUUID();
      db.prepare("INSERT INTO posters (id, club_id, size, status, created_at) VALUES (?, ?, ?, 'pending', ?)").run(posterId, request.params.clubId, request.body.size, nowIso());
      const key = keyOf(request.params.clubId, posterId);
      return reply.code(201).send({ id: posterId, base: mediaBase(), key, ticket: signTicket({ ops: ["put"], keys: [key], max: request.body.size }) });
    } catch (error) { return domain(reply, error); }
  });
  app.post("/api/clubs/:clubId/posters/:posterId/done", {
    schema: { params: { type: "object", properties: { clubId: id, posterId: id }, required: ["clubId", "posterId"] } }, preHandler: guard
  }, async (request, reply) => {
    try {
      const row = db.prepare("SELECT * FROM posters WHERE id = ? AND club_id = ?").get(request.params.posterId, request.params.clubId);
      if (!row) throw new DomainError(404, "Not found.");
      const size = await storage.head(keyOf(row.club_id, row.id));
      if (size == null) throw new DomainError(409, "That upload didn't finish. Try again.");
      if (size > Math.min(row.size, POSTER_MAX_BYTES)) { await storage.remove([keyOf(row.club_id, row.id)]).catch(() => {}); db.prepare("DELETE FROM posters WHERE id = ?").run(row.id); throw new DomainError(413, "That poster was bigger than it said."); }
      db.prepare("UPDATE posters SET status = 'ready', size = ? WHERE id = ?").run(size, row.id);
      return { id: row.id };
    } catch (error) { return domain(reply, error); }
  });
}

/**
 * Hourly: posters of activities that started over 2 days ago are removed (the activity just shows no poster),
 * and so are posters no activity uses (removed or replaced ones, uploads never saved) after a day.
 * A file that can't be removed now is tried again next time.
 */
export async function purgePosters(now = Date.now()) {
  const old = db.prepare("SELECT id, club_id, poster_id FROM rides WHERE poster_id IS NOT NULL AND starts_at <= ? LIMIT 200").all(new Date(now - POSTER_KEEP_MS).toISOString());
  const loose = db.prepare("SELECT id, club_id FROM posters WHERE created_at <= ? AND id NOT IN (SELECT poster_id FROM rides WHERE poster_id IS NOT NULL) LIMIT 200").all(new Date(now - 24 * 60 * 60 * 1000).toISOString());
  let removed = 0;
  for (const p of [...old.map((r) => ({ id: r.poster_id, club_id: r.club_id, ride: r.id })), ...loose]) {
    try {
      await storage.remove([keyOf(p.club_id, p.id)]);
      if (p.ride) db.prepare("UPDATE rides SET poster_id = NULL WHERE id = ?").run(p.ride);
      db.prepare("DELETE FROM posters WHERE id = ?").run(p.id);
      removed++;
    } catch { /* try again next hour */ }
  }
  return removed;
}
