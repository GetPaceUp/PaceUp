// Share an activity with another club.
//
// The host club's admin gets a link (/co/<code>) and sends it to another club's admin on WhatsApp.
// If that club is on PaceUp, its admin ticks the club's own groups: the activity is posted there by
// that club's own number, with that club as organiser, and its list updates there like anywhere else.
// Everyone joins the same activity, so there is one going list. A club not on PaceUp yet is asked to
// join (free). The host club's number never posts in another club's groups.
import { randomBytes, randomUUID } from "node:crypto";
import { db, DomainError, getClubMembership } from "./db.js";
import { getConnection, clubGroups, isClubGroup, rideGroups, partnerGroups, enqueueRideEvent } from "./whatsapp/outbox.js";
import { queuePush } from "./push.js";

const nowIso = () => new Date().toISOString();
const ADMIN_ROLES = ["owner", "admin"];
/** Open links per activity, so a script can't fill the table. */
export const MAX_OPEN_LINKS = 20;
/** Groups one partner club can add to one activity. */
export const MAX_PARTNER_GROUPS = 10;
const JOIN_GRACE_MS = 60 * 60 * 1000;
const appUrl = () => (process.env.APP_BASE_URL || "http://localhost:5173").replace(/\/$/, "");
const cleanLabel = (label) => (typeof label === "string" ? label.replace(/\s+/g, " ").trim().slice(0, 60) || null : null);

const rideRow = (where, value) => db.prepare(`SELECT r.*, c.name AS club_name FROM rides r INNER JOIN clubs c ON c.id = r.club_id WHERE r.${where} = ?`).get(value);
const isOpen = (ride) => ride.status === "published" && Date.now() < new Date(ride.starts_at).getTime() + JOIN_GRACE_MS;
const linkRow = (code) => db.prepare("SELECT * FROM ride_partners WHERE code = ?").get(code);
/** The name the host goes by on this activity: its first group's "Organiser:" name, else the club's name. */
const hostName = (ride) => rideGroups(ride)[0]?.label || ride.club_name;
const clubName = (id) => db.prepare("SELECT name FROM clubs WHERE id = ?").get(id)?.name || "A club";

/** A club can post when its number is meant to be on and it has a posting group. */
function canPost(clubId) {
  const c = getConnection(clubId);
  return Boolean(c && c.desired === "on" && isClubGroup(c, c.group_jid));
}

/** The clubs that have added the activity to their groups (host admins see this): [{ name, groups }]. */
export function partnersOf(rideId) {
  return db.prepare(`SELECT c.name, (SELECT COUNT(*) FROM ride_partner_groups g WHERE g.ride_id = p.ride_id AND g.club_id = p.club_id) AS groups
    FROM ride_partners p INNER JOIN clubs c ON c.id = p.club_id WHERE p.ride_id = ? AND p.club_id IS NOT NULL ORDER BY p.accepted_at`).all(rideId);
}

/** Clubs (besides the host) whose members count for this activity: the ones posting it in their groups. */
export function partnerClubIds(rideId) {
  return db.prepare("SELECT DISTINCT club_id FROM ride_partner_groups WHERE ride_id = ?").all(rideId).map((r) => r.club_id);
}

/** Host admin: a new link to send to another club's admin. */
export function createPartnerLink(clubId, rideId, userId) {
  return db.transaction(() => {
    const ride = rideRow("id", rideId);
    if (!ride || ride.club_id !== clubId) throw new DomainError(404, "Activity not found.");
    if (!isOpen(ride)) throw new DomainError(409, "Publish it first. Sharing closes once it has started.");
    const open = db.prepare("SELECT COUNT(*) AS n FROM ride_partners WHERE ride_id = ? AND club_id IS NULL").get(rideId).n;
    if (open >= MAX_OPEN_LINKS) throw new DomainError(429, "That's a lot of unused links. Send one of the earlier ones.");
    const code = randomBytes(9).toString("base64url");
    db.prepare("INSERT INTO ride_partners (code, ride_id, invited_by, created_at) VALUES (?, ?, ?, ?)").run(code, rideId, userId, nowIso());
    const url = `${appUrl()}/co/${code}`;
    return {
      code, url,
      text: [`*${hostName(ride)}* invited your club to post *${ride.title}* in your WhatsApp groups. Everyone joins one list.`, "", url].join("\n")
    };
  }).immediate();
}

/**
 * What the link shows. Signed out: the activity and a way in. Signed in: the person's own clubs
 * (not the host), each with its groups. A used link belongs to the club that used it.
 */
export function partnerLinkView(code, userId) {
  const link = linkRow(code);
  if (!link) throw new DomainError(404, "This link doesn't work. Ask for a new one.");
  const ride = rideRow("id", link.ride_id);
  if (!ride || ride.status === "draft") throw new DomainError(404, "This link doesn't work. Ask for a new one.");
  const view = {
    activity: { title: ride.title, starts_at: ride.starts_at, meeting_point: ride.meeting_point, code: ride.share_code, category: ride.category || "other" },
    host: hostName(ride),
    state: ride.status === "cancelled" ? "cancelled" : !isOpen(ride) ? "closed" : "open",
    signed_in: Boolean(userId)
  };
  if (!userId) return view;
  const mine = db.prepare(`SELECT c.id, c.name FROM club_memberships m INNER JOIN clubs c ON c.id = m.club_id
    WHERE m.user_id = ? AND m.role IN ('owner', 'admin') ORDER BY c.name`).all(userId).filter((c) => c.id !== ride.club_id);
  const taken = new Set([...rideGroups(ride).map((g) => g.jid), ...partnerGroups(ride.id).map((g) => g.jid)]);
  view.is_host = Boolean(getClubMembership(ride.club_id, userId));
  view.used_by = link.club_id ? clubName(link.club_id) : null;
  view.clubs = mine.filter((c) => !link.club_id || c.id === link.club_id).map((c) => {
    const posted = partnerGroups(ride.id, c.id);
    const labels = new Map(db.prepare("SELECT group_jid, label FROM wa_group_labels WHERE club_id = ?").all(c.id).map((r) => [r.group_jid, r.label]));
    const conn = getConnection(c.id);
    const groups = canPost(c.id) ? clubGroups(conn) : [];
    return {
      id: c.id, name: c.name, can_post: canPost(c.id) && groups.length > 0,
      // Its own groups, minus any this activity already posts in through another club's number.
      groups: groups.filter((g) => !taken.has(g.jid) || posted.some((p) => p.jid === g.jid)).map((g) => ({ jid: g.jid, name: g.name, label: labels.get(g.jid) || null })),
      posted: posted.map((p) => ({ jid: p.jid, label: p.label || null }))
    };
  });
  return view;
}

/**
 * A partner club's admin posts the activity in the club's own groups. Groups it already posted in stay;
 * new ones get the full post from the club's own number. Returns the updated view.
 */
export function acceptPartnerLink(code, userId, { club_id: clubId, groups }) {
  const added = db.transaction(() => {
    const link = linkRow(code);
    if (!link) throw new DomainError(404, "This link doesn't work. Ask for a new one.");
    const ride = rideRow("id", link.ride_id);
    if (!ride || !isOpen(ride)) throw new DomainError(409, "This one has started or was cancelled, so it can't be shared now.");
    if (clubId === ride.club_id) throw new DomainError(400, "This is your own club's activity. Add groups from the activity itself.");
    const membership = getClubMembership(clubId, userId);
    if (!membership || !ADMIN_ROLES.includes(membership.role)) throw new DomainError(403, "Only that club's admins can post in its groups.");
    if (link.club_id && link.club_id !== clubId) throw new DomainError(409, `${clubName(link.club_id)} already used this link. Ask for a new one.`);
    if (!canPost(clubId)) throw new DomainError(409, "Your club's WhatsApp isn't linked yet.");
    const conn = getConnection(clubId);
    const mineAll = clubGroups(conn);
    const already = partnerGroups(ride.id, clubId);
    const taken = new Set([...rideGroups(ride).map((g) => g.jid), ...partnerGroups(ride.id).filter((g) => g.club_id !== clubId).map((g) => g.jid)]);
    const seen = new Set(already.map((g) => g.jid));
    const fresh = [];
    for (const g of groups || []) {
      if (!mineAll.some((m) => m.jid === g?.jid)) throw new DomainError(400, "Pick one of your club's WhatsApp groups.");
      if (taken.has(g.jid)) throw new DomainError(409, "That group already gets this activity.");
      const label = cleanLabel(g.label);
      if (seen.has(g.jid)) {
        // Already posted: only its organiser name can change (used from the next post on).
        db.prepare("UPDATE ride_partner_groups SET organiser_label = ? WHERE ride_id = ? AND club_id = ? AND group_jid = ?").run(label, ride.id, clubId, g.jid);
      } else {
        seen.add(g.jid);
        fresh.push({ jid: g.jid, label });
      }
    }
    if (!fresh.length && !already.length) throw new DomainError(400, "Tick at least one group.");
    if (seen.size > MAX_PARTNER_GROUPS) throw new DomainError(400, `Up to ${MAX_PARTNER_GROUPS} groups per club.`);
    const now = nowIso();
    let pos = already.length;
    for (const g of fresh) {
      db.prepare("INSERT INTO ride_partner_groups (ride_id, club_id, group_jid, organiser_label, position) VALUES (?, ?, ?, ?, ?)").run(ride.id, clubId, g.jid, g.label, pos++);
    }
    for (const g of groups || []) {
      const label = cleanLabel(g.label);
      if (label) db.prepare("INSERT INTO wa_group_labels (club_id, group_jid, label) VALUES (?, ?, ?) ON CONFLICT(club_id, group_jid) DO UPDATE SET label = excluded.label").run(clubId, g.jid, label);
      else db.prepare("DELETE FROM wa_group_labels WHERE club_id = ? AND group_jid = ?").run(clubId, g.jid);
    }
    // The first club to use a link keeps it. A second link for the same club adds to the same partnership.
    const existing = db.prepare("SELECT code FROM ride_partners WHERE ride_id = ? AND club_id = ?").get(ride.id, clubId);
    if (!link.club_id && !existing) db.prepare("UPDATE ride_partners SET club_id = ?, accepted_by = ?, accepted_at = ? WHERE code = ?").run(clubId, userId, now, code);
    if (fresh.length) {
      enqueueRideEvent(ride, "ride_published", fresh.map((g) => ({ clubId, jid: g.jid })));
      db.prepare("INSERT INTO activity_audit_log (id, club_id, ride_id, actor_type, actor_id, action, metadata, created_at) VALUES (?, ?, ?, 'user', ?, 'partner_added', ?, ?)")
        .run(randomUUID(), ride.club_id, ride.id, userId, JSON.stringify({ name: clubName(clubId), groups: fresh.length }), now);
      // The host hears about it on their phone (Lead and whoever sent the link).
      const n = fresh.length;
      queuePush([ride.organiser_id, link.invited_by], { title: ride.title, body: `${clubName(clubId)} is posting it in ${n} more ${n === 1 ? "group" : "groups"}.`, url: `/r/${ride.share_code}` });
    }
    return fresh.length;
  }).immediate();
  return { added, view: partnerLinkView(code, userId) };
}

export function registerPartnerRoutes(app, { requireClubRole, optionalUser }) {
  const id = { type: "string", pattern: "^[0-9a-fA-F-]{36}$" };
  const codeParams = { type: "object", properties: { code: { type: "string", pattern: "^[A-Za-z0-9_-]{8,20}$" } }, required: ["code"] };
  const domain = (reply, error) => {
    if (error instanceof DomainError) return reply.code(error.status).send({ error: error.message });
    throw error;
  };

  app.post("/api/clubs/:clubId/rides/:rideId/partner-links", {
    config: { rateLimit: { max: 30, timeWindow: "1 hour" } },
    schema: { params: { type: "object", properties: { clubId: id, rideId: id }, required: ["clubId", "rideId"] } },
    preHandler: [app.authenticate, requireClubRole(ADMIN_ROLES)]
  }, async (request, reply) => {
    try { return reply.code(201).send({ link: createPartnerLink(request.params.clubId, request.params.rideId, request.user.sub) }); }
    catch (error) { return domain(reply, error); }
  });

  app.get("/api/co/:code", { schema: { params: codeParams }, preHandler: [optionalUser] }, async (request, reply) => {
    try { return { share: partnerLinkView(request.params.code, request.userId) }; }
    catch (error) { return domain(reply, error); }
  });

  app.post("/api/co/:code", {
    config: { rateLimit: { max: 30, timeWindow: "10 minutes" } },
    schema: {
      params: codeParams,
      body: { type: "object", properties: {
        club_id: id,
        groups: { type: "array", maxItems: 20, items: { type: "object", properties: { jid: { type: "string", maxLength: 100 }, label: { type: ["string", "null"], maxLength: 60 } }, required: ["jid"] } }
      }, required: ["club_id", "groups"] }
    },
    preHandler: [app.authenticate]
  }, async (request, reply) => {
    try { const { added, view } = acceptPartnerLink(request.params.code, request.user.sub, request.body); return { added, share: view }; }
    catch (error) { return domain(reply, error); }
  });
}
