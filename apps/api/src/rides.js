// Activities (stored as "rides") and RSVPs.
// Club admins create activities; only club members can join (members-only.js): a member
// who isn't signed in types their WhatsApp number once and is checked against the club's
// WhatsApp groups and member list. Members never sign in.
// A device cookie ties each RSVP to the phone that made it, so only that
// phone (or the signed-in member) can change or cancel it.
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { db, DomainError, getClubMembership } from "./db.js";
import { enqueueRideEvent, enqueueRiderList, clubGroups, rideGroups, rideTargets, ownTargets } from "./whatsapp/outbox.js";
import { resolveJoinerAny, askToJoin, rememberedPerson } from "./members-only.js";
import { partnersOf, partnerClubIds } from "./partners.js";
import { queuePush } from "./push.js";
import { celebrateFirstJoin, logStep } from "./guide.js";
import { shortName } from "./whatsapp/messages.js";
import { posterUrl, checkPoster } from "./posters.js";
import { kmTogether } from "./recap.js";
import { mediaView, startUpload, finishUpload, removeMedia, claimByPhone, mediaPublicKey } from "./media.js";
import { absentWindow, noShowIds, noShowCounts, setNoShow, ABSENT_LOCK_MS } from "./no-shows.js";

const nowIso = () => new Date().toISOString();
const ADMIN_ROLES = ["owner", "admin"];
const isAdmin = (membership) => Boolean(membership && ADMIN_ROLES.includes(membership.role));
const newShareCode = () => randomBytes(9).toString("base64url"); // 12 chars, 72 bits
export const CATEGORIES = ["cycling", "running", "hiking", "swimming", "triathlon", "other"];
// Cycling only: which bikes suit it and how the group rides. Both optional; cleared for any other type.
// A cycling activity always has a bike type (MTB/Hybrid unless set).
export const BIKE_TYPES = ["mtb_hybrid", "mtb", "road", "any"];
export const RIDE_STYLES = ["no_drop", "racing", "drafting", "trails"];
// One per-type choice for running (surface), hiking (difficulty) and swimming (pool or open water).
// Optional, except a swim is in a pool unless set. Cleared for any other type.
export const VARIANTS = { running: ["road", "trail", "track"], hiking: ["easy", "moderate", "hard"], swimming: ["pool", "open_water"] };
export const ALL_VARIANTS = [...new Set(Object.values(VARIANTS).flat())];
const cyclingOnly = (ride) => {
  if (ride.category !== "cycling") { ride.bike_type = null; ride.ride_style = null; }
  else if (!BIKE_TYPES.includes(ride.bike_type)) ride.bike_type = "mtb_hybrid";
  if (ride.ride_style && !RIDE_STYLES.includes(ride.ride_style)) ride.ride_style = null;
  const allowed = VARIANTS[ride.category] || [];
  if (!allowed.includes(ride.variant)) ride.variant = ride.category === "swimming" ? "pool" : null;
  return ride;
};
/** An activity counts as past (the "completed" state) this long after it starts. */
const PAST_AFTER_MS = 12 * 60 * 60 * 1000;
/** People can still join or drop out until an hour after the start (latecomers, last-minute changes). */
export const JOIN_GRACE_MS = 60 * 60 * 1000;
/** The start and midway choices close an hour after the start. */
export const ridingOpen = (ride, now = Date.now()) => now < new Date(ride.starts_at).getTime() + JOIN_GRACE_MS;
/** Joining the "meet us there" place stays open until its time. */
export const meetOpen = (ride, now = Date.now()) => Boolean(ride.meet_point && ride.meet_at) && now < new Date(ride.meet_at).getTime();
export const joiningOpen = (ride, now = Date.now()) => ridingOpen(ride, now) || meetOpen(ride, now);

const EDITABLE = ["title", "starts_at", "meeting_point", "map_url", "meeting_point_2", "meeting_at_2", "map_url_2", "destination", "destination_map_url", "distance_km", "pace", "notes", "capacity", "category", "bike_type", "ride_style", "variant", "wa_group_jid", "poster_id", "meet_point", "meet_at", "meet_map_url"];

/**
 * The optional midway meeting point (people who join on the way): a place and a time, both or neither.
 * Its time is on or after the start and within 12 hours of it. Clearing the place clears the rest.
 */
function checkMidway(ride) {
  if (!ride.meeting_point_2) { ride.meeting_point_2 = null; ride.meeting_at_2 = null; ride.map_url_2 = null; return ride; }
  if (!ride.meeting_at_2) throw new DomainError(400, "Add a time for the midway meeting point.");
  const start = new Date(ride.starts_at).getTime(), mid = new Date(ride.meeting_at_2).getTime();
  if (!(mid >= start) || mid - start > 12 * 60 * 60 * 1000) throw new DomainError(400, "The midway time should be after the start time, on the same outing.");
  return ride;
}

/**
 * The optional "meet us there" place (family and friends who come straight there): a place and a time, both or neither.
 * Its time is on or after the start and within 24 hours of it. Clearing the place clears the rest.
 */
function checkMeet(ride) {
  if (!ride.meet_point) { ride.meet_point = null; ride.meet_at = null; ride.meet_map_url = null; return ride; }
  if (!ride.meet_at) throw new DomainError(400, "Add a time for the place to meet.");
  const start = new Date(ride.starts_at).getTime(), at = new Date(ride.meet_at).getTime();
  if (!(at >= start) || at - start > 24 * 60 * 60 * 1000) throw new DomainError(400, "The meet-up time should be after the start time, on the same day.");
  return ride;
}

/** An activity may post to any of the club's linked groups; null means the club's default group. */
export function checkGroup(clubId, jid) {
  if (!jid) return null;
  const conn = db.prepare("SELECT * FROM whatsapp_connections WHERE club_id = ?").get(clubId);
  if (!clubGroups(conn).some((g) => g.jid === jid)) throw new DomainError(400, "Pick one of the club's WhatsApp groups.");
  return jid;
}

/**
 * A published activity keeps the group it was first posted in. With no group of its own it takes the
 * club's default at publish time, so changing the default later never moves its updates to another group.
 */
function lockGroup(clubId, ride) {
  if (ride.wa_group_jid) return ride.wa_group_jid;
  const conn = db.prepare("SELECT * FROM whatsapp_connections WHERE club_id = ?").get(clubId);
  return conn?.group_jid && clubGroups(conn).some((g) => g.jid === conn.group_jid) ? conn.group_jid : null;
}

/**
 * The groups an activity posts in, from the form's `wa_groups` [{ jid, label }] or the older single `wa_group_jid`.
 * Returns null when the request says nothing about groups. `label` is the "Organiser:" name shown in that group.
 */
function groupsFromInput(clubId, input) {
  let list = null;
  if (Array.isArray(input.wa_groups)) list = input.wa_groups.map((g) => ({ jid: g?.jid, label: g?.label }));
  else if ("wa_group_jid" in input) list = input.wa_group_jid ? [{ jid: input.wa_group_jid, label: undefined }] : [];
  if (!list) return null;
  const seen = new Set();
  const out = [];
  for (const g of list) {
    const jid = checkGroup(clubId, g.jid);
    if (!jid || seen.has(jid)) continue;
    seen.add(jid);
    out.push({ jid, label: typeof g.label === "string" ? g.label.replace(/\s+/g, " ").trim().slice(0, 60) || null : g.label === undefined ? undefined : null });
  }
  return out;
}

/** Writes the activity's groups (in order) and remembers each "Organiser:" name for next time. */
function saveGroups(clubId, rideId, groups) {
  const before = new Map(db.prepare("SELECT group_jid, organiser_label FROM ride_groups WHERE ride_id = ?").all(rideId).map((r) => [r.group_jid, r.organiser_label]));
  db.prepare("DELETE FROM ride_groups WHERE ride_id = ?").run(rideId);
  groups.forEach((g, i) => {
    // A group sent without a label keeps the one it had.
    const label = g.label === undefined ? before.get(g.jid) ?? null : g.label;
    db.prepare("INSERT INTO ride_groups (ride_id, group_jid, organiser_label, position) VALUES (?, ?, ?, ?)").run(rideId, g.jid, label, i);
    if (label) db.prepare("INSERT INTO wa_group_labels (club_id, group_jid, label) VALUES (?, ?, ?) ON CONFLICT(club_id, group_jid) DO UPDATE SET label = excluded.label").run(clubId, g.jid, label);
    else if (g.label === null) db.prepare("DELETE FROM wa_group_labels WHERE club_id = ? AND group_jid = ?").run(clubId, g.jid);
  });
}

export const hashDevice = (token) => createHash("sha256").update(`device:${token}`).digest("hex");

function goingCount(rideId) {
  return db.prepare("SELECT COUNT(*) AS n FROM ride_rsvps WHERE ride_id = ? AND status = 'going' AND riding = 1").get(rideId).n;
}

/** The lead is on the going list by default once the activity is published (they can still drop out). */
function addLead(ride) {
  if (!ride.organiser_id) return;
  if (db.prepare("SELECT 1 FROM ride_rsvps WHERE ride_id = ? AND user_id = ?").get(ride.id, ride.organiser_id)) return;
  const name = db.prepare("SELECT name FROM users WHERE id = ?").get(ride.organiser_id)?.name;
  if (!name) return;
  const now = nowIso();
  db.prepare("INSERT INTO ride_rsvps (id, ride_id, user_id, roster_id, participant_name, device_hash, status, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, NULL, 'going', ?, ?)")
    .run(randomUUID(), ride.id, ride.organiser_id, name, now, now);
}

export { shortName };
const normName = (name) => String(name || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

// ---------------------------------------------------------------- audit

export function logActivity({ clubId, rideId = null, actorType = "user", actorId = null, action, metadata = null }) {
  db.prepare("INSERT INTO activity_audit_log (id, club_id, ride_id, actor_type, actor_id, action, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(randomUUID(), clubId, rideId, actorType, actorId, action, metadata ? JSON.stringify(metadata) : null, nowIso());
}
function rideHistory(rideId) {
  return db.prepare(`
    SELECT a.action, a.actor_type, a.metadata, a.created_at, u.name AS actor_name
    FROM activity_audit_log a LEFT JOIN users u ON u.id = a.actor_id
    WHERE a.ride_id = ? ORDER BY a.created_at DESC, a.rowid DESC LIMIT 30
  `).all(rideId).map((h) => ({ ...h, metadata: h.metadata ? JSON.parse(h.metadata) : null }));
}

// ---------------------------------------------------------------- reads

function getRideRow(where, value) {
  return db.prepare(`
    SELECT r.*, c.name AS club_name, u.name AS organiser_name
    FROM rides r INNER JOIN clubs c ON c.id = r.club_id
    LEFT JOIN users u ON u.id = r.organiser_id WHERE r.${where} = ?
  `).get(value);
}

/** Who is going, in RSVP order. The current roster/account name wins over the name saved at RSVP time. */
export function participants(rideId) {
  return db.prepare(`
    SELECT rs.id, rs.user_id, rs.roster_id, COALESCE(u.name, ro.name, rs.participant_name) AS name, rs.join_point, rs.at_meet, rs.guests, rs.updated_at
    FROM ride_rsvps rs LEFT JOIN users u ON u.id = rs.user_id LEFT JOIN club_roster ro ON ro.id = rs.roster_id
    WHERE rs.ride_id = ? AND rs.status = 'going' AND rs.riding = 1 ORDER BY rs.updated_at, rs.rowid
  `).all(rideId);
}

/** People coming straight to the meet-up place (not on the going list), in the order they joined. */
export function directPeople(rideId) {
  return db.prepare(`
    SELECT rs.id, rs.user_id, rs.roster_id, COALESCE(u.name, ro.name, rs.participant_name) AS name, rs.guests, rs.updated_at
    FROM ride_rsvps rs LEFT JOIN users u ON u.id = rs.user_id LEFT JOIN club_roster ro ON ro.id = rs.roster_id
    WHERE rs.ride_id = ? AND rs.status = 'going' AND rs.riding = 0 ORDER BY rs.updated_at, rs.rowid
  `).all(rideId);
}

/** Everyone expected at the meet-up place: the going list, the people with them, and those coming straight there. */
export function meetSummary(ride, going = participants(ride.id), direct = directPeople(ride.id)) {
  if (!ride.meet_point) return null;
  const guests = going.reduce((n, p) => n + (p.at_meet ? p.guests : 0), 0) + direct.reduce((n, p) => n + p.guests, 0);
  return { expected: going.length + direct.length + guests };
}

function findMyRsvp(ride, { userId, member, deviceHash }) {
  if (member) {
    const own = db.prepare("SELECT * FROM ride_rsvps WHERE ride_id = ? AND user_id = ?").get(ride.id, userId);
    if (own) return own;
  }
  return deviceHash ? db.prepare("SELECT * FROM ride_rsvps WHERE ride_id = ? AND device_hash = ?").get(ride.id, deviceHash) : null;
}

/**
 * The activity as a given viewer may see it. Everyone with the link sees the
 * details and who's going (the names the club knows them by). Admins also see
 * whether each person is on the roster, and the change history. Drafts exist only for admins.
 */
/** The clubs whose members can join: the host, then each partner club posting it in its groups. */
const joinClubs = (ride) => [ride.club_id, ...partnerClubIds(ride.id)];
/** The viewer's membership of the host club, or else of a partner club (members of either join as themselves). */
function anyMembership(ride, userId) {
  if (!userId) return null;
  const own = getClubMembership(ride.club_id, userId);
  if (own) return own;
  for (const clubId of partnerClubIds(ride.id)) { const m = getClubMembership(clubId, userId); if (m) return { ...m, partner: true }; }
  return null;
}
const knownAs = (ride, deviceHash) => { for (const clubId of joinClubs(ride)) { const p = rememberedPerson(clubId, deviceHash); if (p) return p.name; } return null; };

export function rideView(ride, { userId = null, deviceHash = null } = {}) {
  const membership = anyMembership(ride, userId);
  const admin = !membership?.partner && isAdmin(membership);
  if (ride.status === "draft" && !admin) return null;
  const list = participants(ride.id);
  const direct = ride.meet_point ? directPeople(ride.id) : [];
  const mine = findMyRsvp(ride, { userId, member: Boolean(membership), deviceHash });
  const started = new Date(ride.starts_at).getTime() <= Date.now();
  // Admins only: who was marked as a no-show here, and each person's no-shows over the last 90 days.
  const marked = admin ? noShowIds(ride.id) : null;
  const counts = admin ? noShowCounts(ride.club_id) : null;
  const view = {
    id: ride.id, code: ride.share_code, club: { id: ride.club_id, name: ride.club_name },
    title: ride.title, category: ride.category || "other", starts_at: ride.starts_at, meeting_point: ride.meeting_point,
    map_url: ride.map_url, meeting_point_2: ride.meeting_point_2 || null, meeting_at_2: ride.meeting_point_2 ? ride.meeting_at_2 : null,
    map_url_2: ride.meeting_point_2 ? ride.map_url_2 : null,
    meet: ride.meet_point ? {
      point: ride.meet_point, at: ride.meet_at, map_url: ride.meet_map_url || null, open: meetOpen(ride), ...meetSummary(ride, list, direct),
      direct: direct.map((p) => ({ ...(admin ? { id: p.id, kind: p.user_id ? "member" : p.roster_id ? "roster" : "guest" } : {}), name: p.name, guests: p.guests, is_you: Boolean(mine && mine.id === p.id) }))
    } : null,
    destination: ride.destination || null, destination_map_url: ride.destination_map_url || null, distance_km: ride.distance_km, pace: ride.pace, notes: ride.notes,
    bike_type: ride.bike_type || null, ride_style: ride.ride_style || null, variant: ride.variant || null,
    poster_url: posterUrl(ride), ...(admin ? { poster_id: ride.poster_id || null } : {}),
    status: ride.status, cancel_reason: ride.status === "cancelled" ? ride.cancel_reason || null : null, capacity: ride.capacity, going_count: list.length,
    is_full: ride.capacity != null && list.length >= ride.capacity,
    started, joining_open: ride.status === "published" && joiningOpen(ride), riding_open: ride.status === "published" && ridingOpen(ride), past: new Date(ride.starts_at).getTime() < Date.now() - PAST_AFTER_MS,
    organiser: ride.organiser_id ? { name: admin ? ride.organiser_name : shortName(ride.organiser_name) } : null,
    participants: list.map((p) => ({
      ...(admin ? { id: p.id, kind: p.user_id ? "member" : p.roster_id ? "roster" : "guest", no_show: marked.has(p.id), no_shows: counts.get(p.user_id || p.roster_id) || 0 } : {}),
      name: p.name,
      join_point: ride.meeting_point_2 ? p.join_point : 1,
      guests: ride.meet_point && p.at_meet ? p.guests : 0,
      is_you: Boolean(mine && mine.id === p.id)
    })),
    my_rsvp: mine?.status === "going" ? { id: mine.id, name: list.find((p) => p.id === mine.id)?.name || mine.participant_name, listed: Boolean(mine.user_id || mine.roster_id), join_point: ride.meeting_point_2 ? mine.join_point : 1, riding: Boolean(mine.riding), at_meet: Boolean(ride.meet_point && mine.at_meet), guests: ride.meet_point && mine.at_meet ? mine.guests : 0 } : null,
    // known_as: this phone was checked as a club member before, so joining is one tap.
    viewer: { signed_in: Boolean(userId), member: Boolean(membership), admin, known_as: !membership && deviceHash ? knownAs(ride, deviceHash) : null },
    ...(admin ? { wa_group_jid: ride.wa_group_jid || null, wa_groups: rideGroups(ride), partners: partnersOf(ride.id) } : {})
  };
  if (admin) {
    view.history = rideHistory(ride.id);
    view.absent = absentWindow(ride);
    // For the recap card, once it has started.
    if (started) view.recap = { came: list.filter((p) => !marked.has(p.id)).length, km: kmTogether(ride) };
  }
  return view;
}

export function listClubRides(clubId, userId, { when = "upcoming" } = {}) {
  const admin = isAdmin(getClubMembership(clubId, userId));
  const cutoff = new Date(Date.now() - PAST_AFTER_MS).toISOString();
  const past = when === "past";
  return db.prepare(`
    SELECT r.id, r.share_code AS code, r.title, r.category, r.starts_at, r.meeting_point, r.meeting_point_2, r.distance_km, r.status, r.capacity,
      (SELECT COUNT(*) FROM ride_rsvps rs WHERE rs.ride_id = r.id AND rs.status = 'going' AND rs.riding = 1) AS going_count,
      (SELECT status FROM ride_rsvps rs WHERE rs.ride_id = r.id AND rs.user_id = ?) AS my_rsvp,
      (SELECT COUNT(*) FROM ride_rsvps rs WHERE rs.ride_id = r.id AND rs.status = 'going' AND rs.riding = 1 AND rs.no_show = 1) AS no_show_count
    FROM rides r WHERE r.club_id = ? AND ${past ? "r.starts_at < ?" : "r.starts_at >= ?"} AND (r.status != 'draft' OR ?)
    ORDER BY r.starts_at ${past ? "DESC LIMIT 50" : ""}
  `).all(userId, clubId, cutoff, admin ? 1 : 0).map(({ no_show_count, ...r }) => ({
    ...r, my_rsvp: r.my_rsvp === "going" ? "going" : null,
    // Admins only: no-shows, and whether the list can still be marked.
    ...(admin && new Date(r.starts_at).getTime() <= Date.now() ? { no_show_count, can_mark: r.status === "published" && Date.now() < new Date(r.starts_at).getTime() + ABSENT_LOCK_MS } : {})
  }));
}

// ---------------------------------------------------------------- admin writes

export function createRide(clubId, userId, input, { actorType = "user" } = {}) {
  return db.transaction(() => {
    const now = nowIso();
    const ride = {
      id: randomUUID(), club_id: clubId, share_code: newShareCode(), status: input.status === "published" ? "published" : "draft",
      organiser_id: userId, created_by: userId, created_at: now, updated_at: now
    };
    for (const key of EDITABLE) ride[key] = input[key] ?? null;
    let groups = groupsFromInput(clubId, input) || [];
    ride.poster_id = checkPoster(clubId, input.poster_id);
    // Published with no group chosen: the club's default group, locked in now.
    if (ride.status === "published" && !groups.length) { const jid = lockGroup(clubId, { wa_group_jid: null }); if (jid) groups = [{ jid, label: null }]; }
    ride.wa_group_jid = groups[0]?.jid || null;
    ride.category = CATEGORIES.includes(input.category) ? input.category : "other";
    cyclingOnly(ride);
    checkMidway(ride);
    checkMeet(ride);
    db.prepare(`
      INSERT INTO rides (id, club_id, share_code, title, category, bike_type, ride_style, variant, starts_at, meeting_point, map_url, meeting_point_2, meeting_at_2, map_url_2, meet_point, meet_at, meet_map_url, destination, destination_map_url, distance_km, pace, notes, capacity, wa_group_jid, poster_id, status, organiser_id, created_by, created_at, updated_at)
      VALUES (@id, @club_id, @share_code, @title, @category, @bike_type, @ride_style, @variant, @starts_at, @meeting_point, @map_url, @meeting_point_2, @meeting_at_2, @map_url_2, @meet_point, @meet_at, @meet_map_url, @destination, @destination_map_url, @distance_km, @pace, @notes, @capacity, @wa_group_jid, @poster_id, @status, @organiser_id, @created_by, @created_at, @updated_at)
    `).run(ride);
    saveGroups(clubId, ride.id, groups);
    logActivity({ clubId, rideId: ride.id, actorType, actorId: userId, action: ride.status === "published" ? "created_published" : "created_draft" });
    if (ride.status === "published") { addLead(ride); enqueueRideEvent(ride, "ride_published"); }
    return getRideRow("id", ride.id);
  }).immediate();
}

export function updateRide(clubId, rideId, input, actorId = null) {
  return db.transaction(() => {
    const ride = db.prepare("SELECT * FROM rides WHERE id = ? AND club_id = ?").get(rideId, clubId);
    if (!ride) throw new DomainError(404, "Activity not found.");
    if (ride.status === "cancelled") throw new DomainError(409, "This activity was cancelled and can't be changed.");
    const going = goingCount(rideId);
    // The lead alone on the list doesn't stop unpublishing.
    const joined = db.prepare("SELECT COUNT(*) AS n FROM ride_rsvps WHERE ride_id = ? AND status = 'going' AND (user_id IS NULL OR user_id != ?)").get(rideId, ride.organiser_id || "").n;
    const changes = {};
    // Groups: a draft can change them freely. Once published, a group that has been posted in stays; more can be added.
    const asked = groupsFromInput(clubId, input);
    const had = rideGroups(ride);
    let groupPlan = null;
    if (asked) {
      const publishing = ride.status === "published" || input.status === "published";
      let next = asked;
      if (ride.status === "published") {
        const kept = had.map((g) => ({ jid: g.jid, label: asked.find((a) => a.jid === g.jid)?.label ?? undefined }));
        next = [...kept, ...asked.filter((a) => !had.some((g) => g.jid === a.jid))];
      }
      if (publishing && !next.length) { const jid = lockGroup(clubId, { wa_group_jid: null }); if (jid) next = [{ jid, label: null }]; }
      groupPlan = next;
    } else if (input.status === "published" && ride.status !== "published" && !had.length) {
      const jid = lockGroup(clubId, { wa_group_jid: null });
      if (jid) groupPlan = [{ jid, label: null }];
    }
    input = { ...input }; delete input.wa_groups; delete input.wa_group_jid;
    if (groupPlan && (groupPlan[0]?.jid || null) !== (ride.wa_group_jid || null)) input = { ...input, wa_group_jid: groupPlan[0]?.jid || null };
    const labelOf = (list, jid) => list.find((g) => g.jid === jid)?.label ?? null;
    const groupsChanged = Boolean(groupPlan) && (groupPlan.length !== had.length || groupPlan.some((g, i) => g.jid !== had[i]?.jid || (g.label !== undefined && g.label !== labelOf(had, g.jid))));
    if ("poster_id" in input && input.poster_id !== ride.poster_id) input = { ...input, poster_id: checkPoster(clubId, input.poster_id) };
    for (const key of EDITABLE) if (key in input && input[key] !== ride[key]) changes[key] = input[key];
    // Bike and style only belong to a cycling activity; surface, difficulty or water to their own type.
    if (["category", "bike_type", "ride_style", "variant"].some((k) => k in changes)) {
      const merged = cyclingOnly({ ...ride, ...changes });
      for (const k of ["bike_type", "ride_style", "variant"]) { if (merged[k] !== ride[k]) changes[k] = merged[k]; else delete changes[k]; }
    }
    if (["starts_at", "meeting_point_2", "meeting_at_2", "map_url_2"].some((k) => k in changes)) {
      const merged = checkMidway({ ...ride, ...changes });
      for (const k of ["meeting_point_2", "meeting_at_2", "map_url_2"]) { if (merged[k] !== ride[k]) changes[k] = merged[k]; else delete changes[k]; }
    }
    if (["starts_at", "meet_point", "meet_at", "meet_map_url"].some((k) => k in changes)) {
      const merged = checkMeet({ ...ride, ...changes });
      for (const k of ["meet_point", "meet_at", "meet_map_url"]) { if (merged[k] !== ride[k]) changes[k] = merged[k]; else delete changes[k]; }
    }
    if (input.status && input.status !== ride.status) {
      if (input.status === "draft" && joined > 0) {
        throw new DomainError(409, `${joined} ${joined === 1 ? "person has" : "people have"} already joined. Cancel the activity instead of unpublishing it.`);
      }
      changes.status = input.status;
      // Optional reason, kept only when cancelling (one line, trimmed).
      const reason = typeof input.cancel_reason === "string" ? input.cancel_reason.replace(/\s+/g, " ").trim().slice(0, 120) : "";
      if (input.status === "cancelled" && reason) changes.cancel_reason = reason;
    }
    if (changes.capacity != null && changes.capacity < going) {
      throw new DomainError(409, `${going} people are already going. Set the spots to at least that.`);
    }
    const keys = Object.keys(changes);
    if (!keys.length && !groupsChanged) return getRideRow("id", rideId);
    if (keys.length) db.prepare(`UPDATE rides SET ${keys.map((k) => `${k} = @${k}`).join(", ")}, updated_at = @updated_at WHERE id = @id`)
      .run({ ...changes, updated_at: nowIso(), id: rideId });
    if (groupsChanged) saveGroups(clubId, rideId, groupPlan);
    // Midway point removed: everyone joins at the start.
    if ("meeting_point_2" in changes && !changes.meeting_point_2) db.prepare("UPDATE ride_rsvps SET join_point = 1 WHERE ride_id = ?").run(rideId);
    // Meet-up place removed: family counts go, and people who were only coming straight there are dropped from the list.
    if ("meet_point" in changes && !changes.meet_point) {
      db.prepare("UPDATE ride_rsvps SET at_meet = 0, guests = 0 WHERE ride_id = ?").run(rideId);
      db.prepare("UPDATE ride_rsvps SET status = 'cancelled' WHERE ride_id = ? AND riding = 0 AND status = 'going'").run(rideId);
    }
    const updated = getRideRow("id", rideId);

    const fields = keys.filter((k) => k !== "status" && k !== "cancel_reason");
    const action = changes.status === "published" ? "published" : changes.status === "draft" ? "unpublished" : changes.status === "cancelled" ? "cancelled" : "edited";
    const cancelMeta = action === "cancelled" ? { going, ...(changes.cancel_reason ? { reason: changes.cancel_reason } : {}) } : {};
    const metadata = fields.length || Object.keys(cancelMeta).length ? { ...(fields.length ? { fields } : {}), ...cancelMeta } : null;
    logActivity({ clubId, rideId, actorId, action, metadata });

    if (changes.status === "published") { addLead(updated); enqueueRideEvent(updated, "ride_published"); }
    else if (changes.status === "cancelled" && ride.status === "published") enqueueRideEvent(updated, "ride_cancelled");
    else if (ride.status === "published" && updated.status === "published") {
      // A group added after publishing gets the full post, as new. The others carry on as before.
      const added = groupPlan ? groupPlan.map((g) => g.jid).filter((jid) => !had.some((g) => g.jid === jid)) : [];
      if (added.length) enqueueRideEvent(updated, "ride_published", ownTargets(updated, added));
      // Changes go to every group already posted in, partner clubs' groups included.
      const posted = rideTargets(updated).filter((t) => !(t.clubId === updated.club_id && added.includes(t.jid)));
      if (["starts_at", "meeting_point", "meeting_point_2", "meeting_at_2", "meet_point", "meet_at", "destination_map_url"].some((k) => k in changes)) enqueueRideEvent(updated, "ride_updated", added.length ? posted : null);
      if ("capacity" in changes) enqueueRiderList(updated);
    }
    return updated;
  }).immediate();
}

export function removeParticipant(clubId, rideId, rsvpId, actorId) {
  return db.transaction(() => {
    const ride = getRideRow("id", rideId);
    if (!ride || ride.club_id !== clubId) throw new DomainError(404, "Activity not found.");
    const row = db.prepare("SELECT rs.*, COALESCE(u.name, ro.name, rs.participant_name) AS name FROM ride_rsvps rs LEFT JOIN users u ON u.id = rs.user_id LEFT JOIN club_roster ro ON ro.id = rs.roster_id WHERE rs.id = ? AND rs.ride_id = ?").get(rsvpId, rideId);
    if (!row) throw new DomainError(404, "Participant not found.");
    if (row.status === "going") {
      db.prepare("UPDATE ride_rsvps SET status = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso(), rsvpId);
      logActivity({ clubId, rideId, actorId, action: "participant_removed", metadata: { name: row.name } });
      if (ride.status === "published") enqueueRiderList(ride);
    }
    return getRideRow("id", rideId);
  }).immediate();
}

export function getRideByCode(code) { return getRideRow("share_code", code); }

// ---------------------------------------------------------------- RSVP

/**
 * Sets an RSVP. Signed-in club members act as themselves. Everyone else acts
 * through their device token and is checked as a club member by their WhatsApp
 * number (members-only.js). Each person and
 * each device has at most one row per activity (unique indexes). Capacity,
 * duplicate checks and the write run in one write transaction, so simultaneous
 * taps can't overfill or double-book.
 */
export function setRsvp(code, { userId = null, deviceHash = null, status, name = null, phone = null, joinPoint = null, riding, atMeet, guests }) {
  return db.transaction(() => {
    const ride = getRideRow("share_code", code);
    if (!ride || ride.status === "draft") throw new DomainError(404, "Activity not found.");
    if (ride.status === "cancelled") throw new DomainError(409, "This activity was cancelled.");
    if (!joiningOpen(ride)) throw new DomainError(409, ride.meet_point ? "Joining is closed." : "This one has started. Joining is closed.");

    const membership = anyMembership(ride, userId);
    if (!membership && !deviceHash && status === "going") throw new DomainError(400, "Your browser blocked cookies, so we can't save your RSVP. Allow cookies and try again.");
    let row = findMyRsvp(ride, { userId, member: Boolean(membership), deviceHash });
    if (membership && row && row.user_id !== userId) row = null; // this phone's row is someone else's
    const now = nowIso();
    const view = () => rideView(ride, { userId, deviceHash });
    // Meet-up choices. riding: on the going list (default), or coming straight to the meet-up place.
    // atMeet: also at the meet-up place (family and friends come with a count). guests only count there.
    const asked = riding !== undefined || atMeet !== undefined || guests !== undefined;
    const wasRiding = row ? Boolean(row.riding) : true;
    let nowRiding = riding === undefined ? wasRiding : Boolean(riding);
    let nowAtMeet = atMeet === undefined ? Boolean(row?.at_meet) || !nowRiding : Boolean(atMeet);
    if (!nowRiding) nowAtMeet = true;
    if (nowAtMeet && !ride.meet_point) throw new DomainError(400, "There's no meet-up place on this one.");
    let nowGuests = nowAtMeet ? Math.max(0, Math.min(20, Math.trunc(guests === undefined ? row?.guests || 0 : guests) || 0)) : 0;
    if (status === "going") {
      const already = row?.status === "going";
      if (nowRiding && !ridingOpen(ride) && !(already && wasRiding)) throw new DomainError(409, "This one has started. Joining is closed.");
      const sameMeet = already && Boolean(row.at_meet) === nowAtMeet && row.guests === nowGuests && Boolean(row.riding) === nowRiding;
      if (nowAtMeet && !meetOpen(ride) && !sameMeet) throw new DomainError(409, "Joining is closed.");
    }

    if (status === "cancelled") {
      if (!row || row.status !== "going") return view();
      db.prepare("UPDATE ride_rsvps SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now, row.id);
      enqueueRiderList(ride);
      // Phone alert for the Lead (if they turned alerts on), unless the Lead dropped out themselves.
      if (ride.organiser_id && row.user_id !== ride.organiser_id) {
        const who = db.prepare("SELECT COALESCE(u.name, ro.name, rs.participant_name) AS name FROM ride_rsvps rs LEFT JOIN users u ON u.id = rs.user_id LEFT JOIN club_roster ro ON ro.id = rs.roster_id WHERE rs.id = ?").get(row.id)?.name || "Someone";
        queuePush(ride.organiser_id, { title: ride.title, body: `${who} dropped out.`, url: `/r/${ride.share_code}` });
      }
      return view();
    }

    // Already in, only changing where they join (no name sent): keep everything else, including their place on the list.
    if (!membership && row?.status === "going" && !name && !phone && (joinPoint || asked)) {
      const point = joinPoint ? (ride.meeting_point_2 && joinPoint === 2 ? 2 : 1) : row.join_point;
      if (row.join_point !== point || Boolean(row.riding) !== nowRiding || Boolean(row.at_meet) !== nowAtMeet || row.guests !== nowGuests) {
        db.prepare("UPDATE ride_rsvps SET join_point = ?, riding = ?, at_meet = ?, guests = ? WHERE id = ?").run(point, nowRiding ? 1 : 0, nowAtMeet ? 1 : 0, nowGuests, row.id);
        enqueueRiderList(ride);
      }
      return view();
    }

    // Who is joining? Members only: signed-in club members act as themselves; everyone else
    // is checked by their WhatsApp number (or this phone, once it has been checked for this club).
    let who = { user_id: null, roster_id: null }, displayName;
    if (membership) {
      who.user_id = userId;
      displayName = db.prepare("SELECT name FROM users WHERE id = ?").get(userId).name;
    } else {
      const person = resolveJoinerAny(joinClubs(ride), { phone, name, deviceHash });
      who = { user_id: person.user_id, roster_id: person.roster_id };
      displayName = person.name;
    }

    // The same person must not appear twice.
    const taken = `${displayName} is already on the list. If that's you, open the link on the phone you used to join.`;
    let adopted = false; // their earlier (dropped-out) answer, given from another phone: it moves to this one
    for (const col of ["user_id", "roster_id"]) {
      if (!who[col]) continue;
      const other = db.prepare(`SELECT * FROM ride_rsvps WHERE ride_id = ? AND ${col} = ?`).get(ride.id, who[col]);
      if (other && other.id !== row?.id) {
        if (other.status === "going") throw new DomainError(409, taken);
        if (row) db.prepare("DELETE FROM ride_rsvps WHERE id = ?").run(other.id); // stale cancelled row
        else { row = other; adopted = true; }
      }
    }
    const going = participants(ride.id);
    const everyone = [...going, ...directPeople(ride.id)];
    if (everyone.some((p) => p.id !== row?.id && normName(p.name) === normName(displayName))) {
      throw new DomainError(409, who.user_id || who.roster_id ? taken : `Someone called ${displayName} is already on the list. Add your surname so people can tell you apart.`);
    }

    const wasGoing = row?.status === "going";
    // Where they join: the midway point only when there is one. Changing it keeps your place on the list.
    const point = ride.meeting_point_2 ? (joinPoint === 2 ? 2 : joinPoint === 1 ? 1 : (row?.join_point || 1)) : 1;
    if (nowRiding && !(wasGoing && wasRiding) && ride.capacity != null && going.length >= ride.capacity) throw new DomainError(409, "This activity is full.");

    if (row) {
      if (wasGoing && row.user_id === who.user_id && row.roster_id === who.roster_id && row.participant_name === displayName && row.join_point === point && Boolean(row.riding) === nowRiding && Boolean(row.at_meet) === nowAtMeet && row.guests === nowGuests) return view();
      // Re-joining moves you to the end of the list; changing your name does not.
      db.prepare(`UPDATE ride_rsvps SET user_id = @user, roster_id = @roster, participant_name = @name, status = 'going', join_point = @point, riding = @riding, at_meet = @atMeet, guests = @guests,
          device_hash = CASE WHEN @adopt THEN @device ELSE COALESCE(device_hash, @device) END, updated_at = CASE WHEN @rejoin THEN @now ELSE updated_at END WHERE id = @id`)
        .run({ user: who.user_id, roster: who.roster_id, name: displayName, point, device: membership ? null : deviceHash, riding: nowRiding ? 1 : 0, atMeet: nowAtMeet ? 1 : 0, guests: nowGuests, adopt: adopted && !membership ? 1 : 0, rejoin: wasGoing ? 0 : 1, now, id: row.id });
    } else {
      db.prepare("INSERT INTO ride_rsvps (id, ride_id, user_id, roster_id, participant_name, device_hash, status, join_point, riding, at_meet, guests, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'going', ?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), ride.id, who.user_id, who.roster_id, displayName, membership ? null : deviceHash, point, nowRiding ? 1 : 0, nowAtMeet ? 1 : 0, nowGuests, now, now);
    }
    if (!wasGoing) celebrateFirstJoin(ride, who.user_id, displayName);
    enqueueRiderList(ride);
    return view();
  }).immediate();
}

// ---------------------------------------------------------------- HTTP routes

const rideFields = {
  title: { type: "string", minLength: 2, maxLength: 120 },
  category: { type: "string", enum: CATEGORIES },
  bike_type: { type: ["string", "null"], enum: [...BIKE_TYPES, null] },
  ride_style: { type: ["string", "null"], enum: [...RIDE_STYLES, null] },
  variant: { type: ["string", "null"], enum: [...ALL_VARIANTS, null] },
  starts_at: { type: "string", format: "date-time" },
  meeting_point: { type: "string", minLength: 2, maxLength: 200 },
  map_url: { type: ["string", "null"], maxLength: 500, pattern: "^(https://.*)?$" },
  meeting_point_2: { type: ["string", "null"], maxLength: 200 },
  meeting_at_2: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
  map_url_2: { type: ["string", "null"], maxLength: 500, pattern: "^(https://.*)?$" },
  meet_point: { type: ["string", "null"], maxLength: 200 },
  meet_at: { anyOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
  meet_map_url: { type: ["string", "null"], maxLength: 500, pattern: "^(https://.*)?$" },
  destination: { type: ["string", "null"], maxLength: 200 },
  destination_map_url: { type: ["string", "null"], maxLength: 500, pattern: "^(https://.*)?$" },
  distance_km: { type: ["number", "null"], minimum: 0, maximum: 1000 },
  pace: { type: ["string", "null"], maxLength: 60 },
  notes: { type: ["string", "null"], maxLength: 2000 },
  capacity: { type: ["integer", "null"], minimum: 1, maximum: 10000 },
  wa_group_jid: { type: ["string", "null"], maxLength: 100 },
  wa_groups: { type: "array", maxItems: 20, items: { type: "object", properties: { jid: { type: "string", maxLength: 100 }, label: { type: ["string", "null"], maxLength: 60 } }, required: ["jid"] } },
  poster_id: { type: ["string", "null"], pattern: "^[0-9a-fA-F-]{36}$" }
};
const blankToNull = (body) => {
  for (const key of ["map_url", "map_url_2", "meeting_point_2", "meet_point", "meet_map_url", "destination", "destination_map_url", "pace", "notes"]) if (typeof body[key] === "string" && !body[key].trim()) body[key] = null;
  for (const key of ["title", "meeting_point", "meeting_point_2", "meet_point", "destination", "pace", "notes"]) if (typeof body[key] === "string") body[key] = body[key].trim();
  return body;
};

const DEVICE_COOKIE = "paceup_device";
const DEVICE_MAX_AGE = 400 * 24 * 60 * 60; // browsers cap cookie lifetime at 400 days

export function registerRideRoutes(app, { requireClubRole, optionalUser, isProduction = false, publicRateLimit = 30 }) {
  const id = { type: "string", pattern: "^[0-9a-fA-F-]{36}$" };
  const clubParams = { type: "object", properties: { clubId: id }, required: ["clubId"] };
  const rideParams = { type: "object", properties: { clubId: id, rideId: id }, required: ["clubId", "rideId"] };
  const domain = (reply, error) => {
    if (error instanceof DomainError) return reply.code(error.status).send({ error: error.message, ...(error.extra || {}) });
    throw error;
  };
  const deviceHashOf = (request) => {
    const token = request.cookies?.[DEVICE_COOKIE];
    return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? hashDevice(token) : null;
  };
  /** The device token for this browser, issuing one on first RSVP. */
  const ensureDevice = (request, reply) => {
    const existing = deviceHashOf(request);
    if (existing) return existing;
    const token = randomBytes(32).toString("base64url");
    reply.setCookie(DEVICE_COOKIE, token, { httpOnly: true, secure: isProduction, sameSite: "lax", path: "/", maxAge: DEVICE_MAX_AGE });
    return hashDevice(token);
  };
  // New phones logged as "opened a link", per address per hour (the page itself is never refused).
  const newOpens = new Map();
  const NEW_OPENS_PER_HOUR = 30;
  function newOpenAllowed(ip, now = Date.now()) {
    let e = newOpens.get(ip);
    if (!e || e.reset <= now) { if (newOpens.size > 10000) newOpens.clear(); e = { n: 0, reset: now + 3600000 }; newOpens.set(ip, e); }
    return ++e.n <= NEW_OPENS_PER_HOUR;
  }
  // optionalUser sets request.userId (null for visitors and ended sessions); authenticated routes use request.user.
  const viewer = (request) => ({ userId: request.userId !== undefined ? request.userId : (request.user?.sub ?? null), deviceHash: deviceHashOf(request) });

  app.get("/api/clubs/:clubId/rides", {
    schema: { params: clubParams, querystring: { type: "object", properties: { when: { type: "string", enum: ["upcoming", "past"] } } } },
    preHandler: [app.authenticate, requireClubRole(["owner", "admin", "member"])]
  }, async (request) => ({ rides: listClubRides(request.params.clubId, request.user.sub, { when: request.query.when }) }));

  app.post("/api/clubs/:clubId/rides", {
    schema: { params: clubParams, body: { type: "object", properties: { ...rideFields, status: { type: "string", enum: ["draft", "published"] } }, required: ["title", "starts_at", "meeting_point"] } },
    preHandler: [app.authenticate, requireClubRole(ADMIN_ROLES)]
  }, async (request, reply) => {
    try {
      const ride = createRide(request.params.clubId, request.user.sub, blankToNull(request.body));
      return reply.code(201).send({ ride: rideView(ride, viewer(request)) });
    } catch (error) { return domain(reply, error); }
  });

  app.patch("/api/clubs/:clubId/rides/:rideId", {
    schema: { params: rideParams, body: { type: "object", properties: { ...rideFields, status: { type: "string", enum: ["draft", "published", "cancelled"] }, cancel_reason: { type: ["string", "null"], maxLength: 200 } }, minProperties: 1 } },
    preHandler: [app.authenticate, requireClubRole(ADMIN_ROLES)]
  }, async (request, reply) => {
    try {
      const ride = updateRide(request.params.clubId, request.params.rideId, blankToNull(request.body), request.user.sub);
      return { ride: rideView(ride, viewer(request)) };
    } catch (error) { return domain(reply, error); }
  });

  app.delete("/api/clubs/:clubId/rides/:rideId/participants/:rsvpId", {
    schema: { params: { type: "object", properties: { clubId: id, rideId: id, rsvpId: id }, required: ["clubId", "rideId", "rsvpId"] } },
    preHandler: [app.authenticate, requireClubRole(ADMIN_ROLES)]
  }, async (request, reply) => {
    try {
      const ride = removeParticipant(request.params.clubId, request.params.rideId, request.params.rsvpId, request.user.sub);
      return { ride: rideView(ride, viewer(request)) };
    } catch (error) { return domain(reply, error); }
  });

  app.put("/api/clubs/:clubId/rides/:rideId/participants/:rsvpId/no-show", {
    schema: {
      params: { type: "object", properties: { clubId: id, rideId: id, rsvpId: id }, required: ["clubId", "rideId", "rsvpId"] },
      body: { type: "object", properties: { no_show: { type: "boolean" } }, required: ["no_show"] }
    },
    preHandler: [app.authenticate, requireClubRole(ADMIN_ROLES)]
  }, async (request, reply) => {
    try {
      setNoShow(request.params.clubId, request.params.rideId, request.params.rsvpId, request.body.no_show, request.user.sub);
      return { ride: rideView(getRideRow("id", request.params.rideId), viewer(request)) };
    } catch (error) { return domain(reply, error); }
  });

  const codeParams = { type: "object", properties: { code: { type: "string", pattern: "^[A-Za-z0-9_-]{6,16}$" } }, required: ["code"] };

  // Public activity page data. Works signed out.
  app.get("/api/r/:code", { schema: { params: codeParams }, preHandler: [optionalUser] }, async (request, reply) => {
    const ride = getRideByCode(request.params.code);
    let view = ride && rideView(ride, viewer(request));
    if (!view) return reply.code(404).send({ error: "Activity not found." });
    // First-time funnel: a phone (or signed-in person) that isn't running the club opening a join link.
    // Only while joining is open and there's room: a closed or full activity has no I'M IN, so its views aren't drop-offs.
    if (ride.status === "published" && view.joining_open && !view.is_full && !view.viewer?.admin) {
      const known = view.viewer.member || deviceHashOf(request);
      // A phone without a device token gets one here; how many new ones one address can log is capped,
      // so reloading a link without cookies can't grow the table or inflate the count.
      if (known || newOpenAllowed(request.ip)) {
        const subject = view.viewer.member ? `u:${request.userId}` : `d:${ensureDevice(request, reply)}`;
        logStep(subject, ride.club_id, "m_opened");
      }
    }
    return { ride: { ...view, media: mediaView(ride, viewer(request)) } };
  });

  // ---- Photos and videos after the activity (media.js). Files go straight between the phone and storage.
  const mediaParams = { type: "object", properties: { code: codeParams.properties.code, id }, required: ["code", "id"] };
  app.get("/api/media/key", async (request, reply) => reply.header("cache-control", "public, max-age=300").send({ key: mediaPublicKey() }));
  app.get("/api/r/:code/media", { schema: { params: codeParams }, preHandler: [optionalUser] }, async (request, reply) => {
    const ride = getRideByCode(request.params.code);
    if (!ride || ride.status === "draft") return reply.code(404).send({ error: "Activity not found." });
    return { media: mediaView(ride, viewer(request)) };
  });
  app.post("/api/r/:code/media", {
    config: { rateLimit: { max: 120, timeWindow: "10 minutes" } },
    schema: { params: codeParams, body: { type: "object", properties: {
      kind: { type: "string", enum: ["photo", "video"] }, mime: { type: "string", maxLength: 60 }, size: { type: "integer", minimum: 1 },
      filename: { type: "string", maxLength: 200 }, duration: { type: ["number", "null"], minimum: 0, maximum: 100000 } }, required: ["kind", "mime", "size"] } },
    preHandler: [optionalUser]
  }, async (request, reply) => {
    try { return reply.code(201).send(startUpload(request.params.code, { ...viewer(request), ...request.body })); }
    catch (error) { return domain(reply, error); }
  });
  app.post("/api/r/:code/media/:id/done", { config: { rateLimit: { max: 120, timeWindow: "10 minutes" } }, schema: { params: mediaParams }, preHandler: [optionalUser] }, async (request, reply) => {
    try { return { media: await finishUpload(request.params.code, request.params.id, viewer(request)) }; }
    catch (error) { return domain(reply, error); }
  });
  app.delete("/api/r/:code/media/:id", { schema: { params: mediaParams }, preHandler: [optionalUser] }, async (request, reply) => {
    try { return { media: removeMedia(request.params.code, request.params.id, viewer(request)) }; }
    catch (error) { return domain(reply, error); }
  });
  app.post("/api/r/:code/media/claim", {
    config: { rateLimit: { max: 10, timeWindow: "10 minutes" } },
    schema: { params: codeParams, body: { type: "object", properties: { phone: { type: "string", maxLength: 30 } }, required: ["phone"] } },
    preHandler: [optionalUser]
  }, async (request, reply) => {
    try { return { media: claimByPhone(request.params.code, { phone: request.body.phone, deviceHash: ensureDevice(request, reply) }) }; }
    catch (error) { return domain(reply, error); }
  });

  // First-time funnel: someone tapped I'M IN (before typing their number). Nothing else changes.
  app.post("/api/r/:code/step", {
    config: { rateLimit: { max: publicRateLimit, timeWindow: "10 minutes" } },
    schema: { params: codeParams, body: { type: "object", properties: { step: { type: "string", enum: ["m_tapped"] } }, required: ["step"] } },
    preHandler: [optionalUser]
  }, async (request) => {
    const ride = getRideByCode(request.params.code);
    const member = ride && request.userId && getClubMembership(ride.club_id, request.userId);
    const subject = member ? `u:${request.userId}` : (deviceHashOf(request) ? `d:${deviceHashOf(request)}` : null);
    if (ride && subject) logStep(subject, ride.club_id, request.body.step);
    return { ok: true };
  });

  app.put("/api/r/:code/rsvp", {
    config: { rateLimit: { max: publicRateLimit, timeWindow: "10 minutes" } },
    schema: {
      params: codeParams,
      body: { type: "object", properties: { status: { type: "string", enum: ["going", "cancelled"] }, name: { type: "string", maxLength: 80 }, phone: { type: "string", maxLength: 30 }, join_point: { type: "integer", enum: [1, 2] }, riding: { type: "boolean" }, at_meet: { type: "boolean" }, guests: { type: "integer", minimum: 0, maximum: 20 } }, required: ["status"] }
    },
    preHandler: [optionalUser]
  }, async (request, reply) => {
    try {
      const ride = getRideByCode(request.params.code);
      const membership = request.userId && ride ? anyMembership(ride, request.userId) : null;
      // Members act as themselves; everyone else needs this browser's device token.
      const deviceHash = membership ? deviceHashOf(request) : (request.body.status === "going" ? ensureDevice(request, reply) : deviceHashOf(request));
      const result = setRsvp(request.params.code, { userId: request.userId, deviceHash, status: request.body.status, name: request.body.name, phone: request.body.phone, joinPoint: request.body.join_point, riding: request.body.riding, atMeet: request.body.at_meet, guests: request.body.guests });
      if (request.body.status === "going" && ride) {
        const subject = membership ? `u:${request.userId}` : deviceHash ? `d:${deviceHash}` : null;
        if (subject) logStep(subject, ride.club_id, "m_joined");
      }
      return { ride: result };
    } catch (error) { return domain(reply, error); }
  });

  // Not a member: ask to join. The Lead hears about it (once a day per number).
  app.post("/api/r/:code/ask", {
    config: { rateLimit: { max: publicRateLimit, timeWindow: "1 hour" } },
    schema: { params: codeParams, body: { type: "object", properties: { name: { type: "string", maxLength: 80 }, phone: { type: "string", maxLength: 30 } }, required: ["name", "phone"] } }
  }, async (request, reply) => {
    try {
      const ride = getRideByCode(request.params.code);
      if (!ride || ride.status !== "published") throw new DomainError(404, "Activity not found.");
      return askToJoin(ride, { phone: request.body.phone, name: request.body.name });
    } catch (error) { return domain(reply, error); }
  });
}
