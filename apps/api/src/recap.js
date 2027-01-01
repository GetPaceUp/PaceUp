// After an activity: a recap for the club group ("22 of us. 21 km each."), as a picture the admin's phone
// draws (sent up like a poster, posters.js) or as plain text when there is no picture. Also the calendar
// file behind "Add to calendar".
import { randomUUID } from "node:crypto";
import { db, DomainError } from "./db.js";
import { getConnection, isClubGroup, clubGroups, rideGroups } from "./whatsapp/outbox.js";
import { rideLink } from "./whatsapp/messages.js";
import { getRideByCode } from "./rides.js";
import { checkPoster } from "./posters.js";

/** How many came: everyone on the going list, minus no-shows an admin marked. */
export const cameCount = (rideId) => db.prepare("SELECT COUNT(*) AS n FROM ride_rsvps WHERE ride_id = ? AND status = 'going' AND riding = 1 AND no_show = 0").get(rideId).n;

/** Kilometres together, or null when it can't be known (no distance, or some people joined midway). */
export function kmTogether(ride) {
  if (!ride.distance_km) return null;
  if (ride.meeting_point_2 && db.prepare("SELECT 1 FROM ride_rsvps WHERE ride_id = ? AND status = 'going' AND riding = 1 AND no_show = 0 AND join_point = 2").get(ride.id)) return null;
  return Math.round(ride.distance_km * cameCount(ride.id) * 10) / 10;
}

export function recapText(ride) {
  const n = cameCount(ride.id), km = kmTogether(ride);
  return [`👏 *${ride.title}*`, `${n} of us showed up.${km && n > 1 ? ` ${km} km together.` : ""}`, "", rideLink(ride)].join("\n");
}

/** Queues the recap for every group of the club the activity was posted in. Uses the outbox's club shout-out kind. */
export function postRecap(clubId, rideId, posterId = null) {
  return db.transaction(() => {
    const ride = db.prepare("SELECT * FROM rides WHERE id = ? AND club_id = ?").get(rideId, clubId);
    if (!ride) throw new DomainError(404, "Activity not found.");
    if (ride.status !== "published" || new Date(ride.starts_at).getTime() > Date.now()) throw new DomainError(409, "The recap is ready once the activity has started.");
    if (!cameCount(ride.id)) throw new DomainError(409, "No one was on the list.");
    const conn = getConnection(clubId);
    if (!conn || conn.status !== "connected" || !isClubGroup(conn, conn.group_jid)) throw new DomainError(409, "Connect WhatsApp and pick a group first.");
    const linked = new Set(clubGroups(conn).map((g) => g.jid));
    const own = rideGroups(ride);
    const targets = own.length ? own.map((g) => g.jid).filter((jid) => linked.has(jid)) : [conn.group_jid];
    if (!targets.length) throw new DomainError(409, "This activity's group is no longer linked.");
    const recent = db.prepare("SELECT 1 FROM outbox WHERE ride_id = ? AND kind = 'regulars' AND (status = 'pending' OR sent_at >= ?)")
      .get(ride.id, new Date(Date.now() - 10 * 60 * 1000).toISOString());
    if (recent) throw new DomainError(409, "Already posted. It can take a minute to appear in the group.");
    const payload = JSON.stringify({ recap: ride.id, poster_id: checkPoster(clubId, posterId) });
    const now = new Date().toISOString();
    for (const jid of targets) {
      db.prepare("INSERT INTO outbox (id, club_id, ride_id, kind, status, not_before, payload, created_at, group_jid) VALUES (?, ?, ?, 'regulars', 'pending', ?, ?, ?, ?)")
        .run(randomUUID(), clubId, ride.id, now, payload, now, jid);
    }
    return { queued: targets.length };
  }).immediate();
}

const stamp = (iso) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const esc = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
/** Calendar lines hold at most 75 bytes; longer ones continue on the next line after a space. */
function fold(line) {
  const out = [];
  let cur = "", size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (size + n > 73) { out.push(cur); cur = ""; size = 0; }
    cur += ch; size += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

/** The activity as a calendar file. point 2 = the midway meeting point. Two hours long: activities have no end time. */
export function calendarFile(ride, point = 1) {
  const meet = point === 3 && ride.meet_point && ride.meet_at;
  const mid = !meet && point === 2 && ride.meeting_point_2 && ride.meeting_at_2;
  const start = meet ? ride.meet_at : mid ? ride.meeting_at_2 : ride.starts_at;
  const map = meet ? ride.meet_map_url : mid ? ride.map_url_2 : ride.map_url;
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//PaceUp//Activities//EN", "METHOD:PUBLISH", "BEGIN:VEVENT",
    `UID:${ride.share_code}@getpaceup.com`, `DTSTAMP:${stamp(ride.updated_at || new Date())}`,
    `DTSTART:${stamp(start)}`, `DTEND:${stamp(new Date(start).getTime() + 2 * 60 * 60 * 1000)}`,
    `SUMMARY:${esc(ride.title)}`, `LOCATION:${esc(meet ? ride.meet_point : mid ? ride.meeting_point_2 : ride.meeting_point)}`,
    `DESCRIPTION:${esc([ride.club_name, map, rideLink(ride)].filter(Boolean).join("\n"))}`, `URL:${rideLink(ride)}`,
    "BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${esc(ride.title)}`, "TRIGGER:-PT1H", "END:VALARM",
    "END:VEVENT", "END:VCALENDAR"
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

export function registerRecapRoutes(app, { requireClubRole }) {
  const uuid = { type: "string", pattern: "^[0-9a-fA-F-]{36}$" };
  app.post("/api/clubs/:clubId/rides/:rideId/recap", {
    schema: { params: { type: "object", properties: { clubId: uuid, rideId: uuid }, required: ["clubId", "rideId"] },
      body: { type: "object", properties: { poster_id: { anyOf: [uuid, { type: "null" }] } } } },
    preHandler: [app.authenticate, requireClubRole(["owner", "admin"])]
  }, async (req, reply) => {
    try { return postRecap(req.params.clubId, req.params.rideId, req.body?.poster_id || null); }
    catch (error) {
      if (error instanceof DomainError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  });
  app.get("/api/r/:code/calendar.ics", {
    schema: { params: { type: "object", properties: { code: { type: "string", pattern: "^[A-Za-z0-9_-]{6,16}$" } }, required: ["code"] },
      querystring: { type: "object", properties: { point: { type: "integer", enum: [1, 2, 3] } } } }
  }, async (req, reply) => {
    const ride = getRideByCode(req.params.code);
    if (!ride || ride.status !== "published") return reply.code(404).send({ error: "Activity not found." });
    return reply.header("content-type", "text/calendar; charset=utf-8").header("content-disposition", 'inline; filename="activity.ics"').header("cache-control", "no-store").send(calendarFile(ride, req.query.point));
  });
}
