// WhatsApp outbox: activity events are written here in the same transaction as the
// change that caused them, and a separate worker process delivers them. Nothing
// in the request path ever talks to WhatsApp, so RSVPs work while it is down.
import { randomUUID } from "node:crypto";
import { db } from "../db.js";

// How long a link code (or QR session) waits to be used before the worker gives up.
export const PAIRING_TIMEOUT_MS = 5 * 60 * 1000;

export const LIST_INTERVAL_MS = 30 * 1000;       // at most one participant-list post per activity per 30 s
export const MULTI_LIST_INTERVAL_MS = 2 * 60 * 1000; // an activity in several groups: each group's list at most every 2 min
export const STAGGER_MS = [20000, 60000];        // gap between one activity's posts to different groups
export const LIST_RESERVE = 4;                   // list reposts stop this many short of the hourly cap, so new activities still go out
export const FIRST_LIST_DELAY_MS = 20 * 1000;    // let the first few taps of a burst gather
export const HOURLY_CAP = 20;                    // posts per club number per rolling hour
export const MAX_ATTEMPTS = 8;

const iso = (ms) => new Date(ms).toISOString();
const jitter = (min, max) => min + Math.floor(Math.random() * (max - min));

export function getConnection(clubId) {
  return db.prepare("SELECT * FROM whatsapp_connections WHERE club_id = ?").get(clubId);
}

/**
 * The groups the Super Admin linked to this club. The linked number may be a personal
 * phone, so club admins never see or use any other group it is in.
 */
export function allowedGroupIds(conn) {
  try { const list = JSON.parse(conn?.allowed_groups_json || "[]"); return Array.isArray(list) ? list : []; } catch { return []; }
}
export const isClubGroup = (conn, jid) => Boolean(jid) && allowedGroupIds(conn).includes(jid);

/** The groups whose members make up the club's member list. Defaults to the posting group. */
export function memberGroups(conn) {
  let list = [];
  try { const l = JSON.parse(conn?.member_groups_json || "null"); if (Array.isArray(l)) list = l; } catch {}
  if (!list.length && conn?.group_jid) list = [conn.group_jid];
  return list.filter((jid) => isClubGroup(conn, jid));
}
/** Every WhatsApp group this number is in: [{ jid, name, size }]. Super Admin only. */
export const knownGroups = (conn) => { try { return JSON.parse(conn?.groups_json || "[]"); } catch { return []; } };
/** The number's groups that belong to this club: the only ones club admins see or post to. */
export const clubGroups = (conn) => knownGroups(conn).filter((g) => isClubGroup(conn, g.jid));

/** Posting is set up when a club is connected (or meant to be) and has chosen a group. */
function postingConfigured(clubId) {
  const c = getConnection(clubId);
  return Boolean(c && c.desired === "on" && isClubGroup(c, c.group_jid));
}

function insert(row) {
  db.prepare(`
    INSERT INTO outbox (id, club_id, ride_id, kind, status, not_before, created_at, group_jid)
    VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
  `).run(randomUUID(), row.clubId, row.rideId ?? null, row.kind, iso(row.notBefore), iso(Date.now()), row.groupJid ?? null);
}

/** The groups an activity posts in, in order: [{ jid, label }]. label = the "Organiser:" name shown there (blank = the club's name). */
export function rideGroups(ride) {
  const rows = db.prepare("SELECT group_jid AS jid, organiser_label AS label FROM ride_groups WHERE ride_id = ? ORDER BY position, rowid").all(ride.id);
  if (rows.length) return rows;
  return ride.wa_group_jid ? [{ jid: ride.wa_group_jid, label: ride.organiser_label || null }] : [];
}

/** Partner clubs' groups for an activity: [{ club_id, jid, label }]. Each is posted in by that club's own number. */
export function partnerGroups(rideId, clubId = null) {
  return db.prepare(`SELECT club_id, group_jid AS jid, organiser_label AS label FROM ride_partner_groups WHERE ride_id = ? ${clubId ? "AND club_id = ?" : ""} ORDER BY position, rowid`)
    .all(...(clubId ? [rideId, clubId] : [rideId]));
}

/**
 * Every place an activity posts: [{ clubId, jid }]. The host club's groups (jid null = its default group,
 * for activities from before groups were chosen), then each partner club's groups.
 */
export function rideTargets(ride) {
  const own = rideGroups(ride).map((g) => ({ clubId: ride.club_id, jid: g.jid }));
  return [...(own.length ? own : [{ clubId: ride.club_id, jid: null }]), ...partnerGroups(ride.id).map((g) => ({ clubId: g.club_id, jid: g.jid }))];
}

// The same club and group as @c/@g. An outbox row with no group of its own belongs to the activity's first group (@p).
export const SAME_GROUP = "(club_id = @c AND (group_jid IS @g OR (group_jid IS NULL AND @g IS @p)))";

/**
 * One post per target, spread out per number: each club's first goes at once, each next one of that
 * club 20 to 60 seconds after its last. Clubs without posting set up are left out.
 */
function perGroup(ride, targets, make) {
  const all = rideTargets(ride);
  const list = targets || all;
  const byClub = new Map();
  for (const t of list) byClub.set(t.clubId, [...(byClub.get(t.clubId) || []), t.jid]);
  for (const [clubId, jids] of byClub) {
    if (!postingConfigured(clubId)) continue;
    let at = 0;
    jids.forEach((jid, i) => { if (i) at += jitter(STAGGER_MS[0], STAGGER_MS[1]); make(clubId, jid, at, all.length); });
  }
}
/** Host-club groups only, as targets. */
export const ownTargets = (ride, jids) => jids.map((jid) => ({ clubId: ride.club_id, jid }));

export function enqueueRideEvent(ride, kind, targets = null) {
  if (kind === "ride_cancelled") {
    db.prepare("UPDATE outbox SET status = 'skipped', last_error = 'ride cancelled' WHERE ride_id = ? AND status = 'pending'").run(ride.id);
  }
  const first = Date.now() + jitter(3000, 9000);
  perGroup(ride, targets, (clubId, groupJid, at) => insert({ clubId, rideId: ride.id, kind, groupJid, notBefore: first + at }));
}

/**
 * Called on every RSVP change. Coalesces: if a list post for this activity is already
 * waiting in a group, it will pick up this change when it is sent; otherwise schedule one
 * no sooner than 30 seconds (2 minutes when it is in several groups) after that group's last list post.
 */
export function enqueueRiderList(ride) {
  perGroup(ride, null, (clubId, groupJid, at, count) => {
    const p = { c: clubId, g: groupJid, p: ride.wa_group_jid || null, r: ride.id };
    const waiting = groupJid === null
      ? db.prepare("SELECT 1 FROM outbox WHERE ride_id = @r AND club_id = @c AND kind = 'rider_list' AND status = 'pending'").get(p)
      : db.prepare(`SELECT 1 FROM outbox WHERE ride_id = @r AND kind = 'rider_list' AND status = 'pending' AND ${SAME_GROUP}`).get(p);
    if (waiting) return;
    const last = (groupJid === null
      ? db.prepare("SELECT MAX(sent_at) AS t FROM outbox WHERE ride_id = @r AND club_id = @c AND kind = 'rider_list' AND status = 'sent'").get(p)
      : db.prepare(`SELECT MAX(sent_at) AS t FROM outbox WHERE ride_id = @r AND kind = 'rider_list' AND status = 'sent' AND ${SAME_GROUP}`).get(p)).t;
    const gap = count > 1 ? MULTI_LIST_INTERVAL_MS : LIST_INTERVAL_MS;
    const earliest = Math.max(Date.now() + FIRST_LIST_DELAY_MS + at, last ? new Date(last).getTime() + gap : 0);
    insert({ clubId, rideId: ride.id, kind: "rider_list", groupJid, notBefore: earliest + jitter(0, 15000) });
  });
}

/** One post in each of the activity's groups asking people to add photos and videos (media-prompts.js). Never twice. */
export function enqueueMediaPost(ride) {
  if (!rideGroups(ride).length) return;
  const first = Date.now() + jitter(20000, 60000);
  perGroup(ride, null, (clubId, groupJid, at) => {
    const p = { c: clubId, g: groupJid, p: ride.wa_group_jid || null, r: ride.id };
    if (db.prepare(`SELECT 1 FROM outbox WHERE ride_id = @r AND kind = 'media' AND ${SAME_GROUP}`).get(p)) return;
    insert({ clubId, rideId: ride.id, kind: "media", groupJid, notBefore: first + at });
  });
}

export function enqueueTest(clubId) {
  insert({ clubId, kind: "test", notBefore: Date.now() });
}

export function outboxStats(clubId) {
  const since = iso(Date.now() - 24 * 60 * 60 * 1000);
  return {
    pending: db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE club_id = ? AND status = 'pending'").get(clubId).n,
    sent_24h: db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE club_id = ? AND status = 'sent' AND sent_at >= ?").get(clubId, since).n,
    failed_24h: db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE club_id = ? AND status = 'failed' AND created_at >= ?").get(clubId, since).n,
    last_sent_at: db.prepare("SELECT MAX(sent_at) AS t FROM outbox WHERE club_id = ? AND status = 'sent'").get(clubId).t
  };
}
