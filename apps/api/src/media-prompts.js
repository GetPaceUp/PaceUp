// The "add your photos and videos" prompt. A few hours after an activity starts, everyone who was there
// is asked once, from the club's own number: one by one when fewer than 10 people were there, otherwise
// one post in the activity's own WhatsApp group. If an admin marked no-shows, they are left out.
// Careful with the club number: once per person per activity, ~1 minute apart, nothing at night,
// at most 30 of these 1:1 messages a day per number.
import { randomUUID } from "node:crypto";
import { db } from "./db.js";
import { enqueueMediaPost } from "./whatsapp/outbox.js";
import { mediaText, mediaDirectText } from "./whatsapp/messages.js";

const HOUR = 60 * 60 * 1000;
export const PROMPT_AFTER_MS = 4 * HOUR;
const GIVE_UP_MS = 20 * HOUR;          // uploads close 24 h after the start; later than this isn't worth sending
export const GROUP_FROM = 10;           // this many present or more: one group post
export const DAILY_CAP = 30;            // 1:1 upload prompts per club number per rolling 24 h
export const GAP_MS = [55 * 1000, 80 * 1000];
const QUIET_START = 22, QUIET_END = 7;
const iso = (ms) => new Date(ms).toISOString();
const localHour = (ms) => Number(new Date(ms).toLocaleString("en-GB", { timeZone: process.env.PACEUP_TIMEZONE || "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" }));

/** Who was there: everyone on the going list, minus marked no-shows (when any are marked), minus those who already added something. */
export function presentPeople(ride) {
  const rows = db.prepare(`
    SELECT rs.id, rs.user_id, rs.roster_id, rs.no_show,
      COALESCE(u.name, ro.name, rs.participant_name) AS name, COALESCE(u.phone, ro.phone) AS phone
    FROM ride_rsvps rs LEFT JOIN users u ON u.id = rs.user_id LEFT JOIN club_roster ro ON ro.id = rs.roster_id
    WHERE rs.ride_id = ? AND rs.status = 'going' ORDER BY rs.updated_at, rs.rowid`).all(ride.id);
  const marked = rows.some((r) => r.no_show);
  return rows.filter((r) => !(marked && r.no_show));
}
const uploaded = (rideId) => new Set(db.prepare("SELECT uploader_key FROM ride_media WHERE ride_id = ? AND status != 'deleted'").all(rideId).map((r) => r.uploader_key));

export function queueMediaPrompts(now = Date.now()) {
  const h = localHour(now);
  if (h >= QUIET_START || h < QUIET_END) return 0;
  const due = db.prepare(`SELECT r.*, c.name AS club_name FROM rides r INNER JOIN clubs c ON c.id = r.club_id
    WHERE r.status = 'published' AND r.media_prompt_at IS NULL AND r.starts_at <= ?`).all(iso(now - PROMPT_AFTER_MS));
  let queued = 0;
  for (const ride of due) {
    db.transaction(() => {
      db.prepare("UPDATE rides SET media_prompt_at = ? WHERE id = ? AND media_prompt_at IS NULL").run(iso(now), ride.id);
      if (new Date(ride.starts_at).getTime() < now - GIVE_UP_MS) return;
      const conn = db.prepare("SELECT 1 FROM whatsapp_connections WHERE club_id = ? AND desired = 'on' AND phone IS NOT NULL").get(ride.club_id);
      if (!conn) return;
      const present = presentPeople(ride);
      if (!present.length) return;
      if (present.length >= GROUP_FROM) { enqueueMediaPost(ride); queued++; return; }
      const done = uploaded(ride.id);
      const people = present.filter((p) => p.phone && !done.has(`r:${p.id}`) && !(p.user_id && done.has(`u:${p.user_id}`)));
      // Rolling-24h budget for this number; what doesn't fit waits for the oldest to age out.
      const recent = db.prepare("SELECT COALESCE(not_before, created_at) AS t FROM whatsapp_direct WHERE club_id = ? AND kind = 'media' AND created_at >= ? ORDER BY t").all(ride.club_id, iso(now - 24 * HOUR)).map((r) => new Date(r.t).getTime());
      const last = db.prepare("SELECT MAX(not_before) AS t FROM whatsapp_direct WHERE club_id = ? AND kind = 'media' AND status = 'pending'").get(ride.club_id).t;
      let at = Math.max(now + 20 * 1000, last ? new Date(last).getTime() + GAP_MS[0] : 0);
      const expires = Math.min(now + 8 * HOUR, new Date(ride.starts_at).getTime() + 23 * HOUR);
      const slots = recent.slice();
      for (const p of people) {
        // The 30th-from-last message in the window must be a day old before another goes.
        if (slots.length >= DAILY_CAP) at = Math.max(at, slots[slots.length - DAILY_CAP] + 24 * HOUR);
        if (at > expires) break;
        db.prepare("INSERT INTO whatsapp_direct (id, club_id, to_phone, text, kind, not_before, expires_at, created_at) VALUES (?, ?, ?, ?, 'media', ?, ?, ?)")
          .run(randomUUID(), ride.club_id, p.phone, mediaDirectText(ride, p.name), iso(at), iso(expires), iso(now));
        slots.push(at);
        at += GAP_MS[0] + Math.random() * (GAP_MS[1] - GAP_MS[0]);
        queued++;
      }
    }).immediate();
  }
  return queued;
}
