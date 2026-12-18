import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { useTempDatabase, makeClient } from "./helpers.js";

useTempDatabase();
process.env.APP_BASE_URL = "https://paceup.example";
const { buildApp } = await import("../src/server.js");
const { db } = await import("../src/db.js");
const { WhatsAppWorker } = await import("../src/whatsapp/worker.js");
const { fakeAdapter, sent, fakeSessions } = await import("../src/whatsapp/fake-adapter.js");
const app = await buildApp({ logger: false, authRateLimit: 1000 });
const { call, registerOwner } = makeClient(app);
const worker = new WhatsAppWorker({ adapter: fakeAdapter, dataDir: mkdtempSync(join(tmpdir(), "wa-")), log: {}, sendGapMs: [0, 1] });
const settle = () => new Promise((r) => setTimeout(r, 10));
const makeDue = () => { worker.nextSendAt.clear(); return db.prepare("UPDATE outbox SET not_before = ? WHERE status = 'pending'").run(new Date(Date.now() - 1000).toISOString()); };
const pending = (rideId) => db.prepare("SELECT * FROM outbox WHERE ride_id = ? AND status = 'pending'").all(rideId);
const inDays = (d) => new Date(Date.now() + d * 86400000).toISOString();
async function deliverAll() { for (let i = 0; i < 10 && db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'pending'").get().n; i++) { makeDue(); await worker.tick(); } }

const host = await registerOwner("Gaurav Host", "host@example.com", "Giant Riding Club");
const partner = await registerOwner("Dev Partner", "dev@example.com", "Delhi Roadies Club");
const outsider = await registerOwner("Nina None", "nina@example.com", "No WhatsApp Club");

/** Links a number to the club, lets the club use all its groups, and picks the first as the default. */
async function linkNumber(club, phone) {
  db.prepare("UPDATE users SET platform_role = 'super_admin' WHERE id = ?").run(club.user.id);
  try {
    await call("POST", `/api/clubs/${club.clubId}/whatsapp/connect`, { cookie: club.cookie });
    await worker.tick();
    fakeSessions.get(club.clubId).scan(phone);
    await settle();
    const jids = fakeSessions.get(club.clubId).groups.map((g) => g.jid);
    assert.equal((await call("PUT", `/api/platform/clubs/${club.clubId}/whatsapp-groups`, { cookie: club.cookie, payload: { jids } })).statusCode, 200);
    assert.equal((await call("PUT", `/api/clubs/${club.clubId}/whatsapp/group`, { cookie: club.cookie, payload: { jid: jids[0] } })).statusCode, 200);
    return jids;
  } finally { db.prepare("UPDATE users SET platform_role = 'user' WHERE id = ?").run(club.user.id); }
}
const hostGroups = await linkNumber(host, "919800000001");
const partnerGroups = await linkNumber(partner, "919800000002");

const ride = (await call("POST", `/api/clubs/${host.clubId}/rides`, { cookie: host.cookie, payload: {
  title: "Pre GRC Ride", category: "cycling", starts_at: inDays(3), meeting_point: "Sector 29", status: "published", wa_groups: [{ jid: hostGroups[0] }] } })).json().ride;
await deliverAll();
let link;

test("only the host's admins make a share link; the link text names the host club", async () => {
  assert.equal((await call("POST", `/api/clubs/${host.clubId}/rides/${ride.id}/partner-links`, { cookie: partner.cookie })).statusCode, 404);
  const res = await call("POST", `/api/clubs/${host.clubId}/rides/${ride.id}/partner-links`, { cookie: host.cookie });
  assert.equal(res.statusCode, 201, res.body);
  link = res.json().link;
  // With an "Organiser:" name on its group, the link goes by that name instead of the club's.
  db.prepare("UPDATE ride_groups SET organiser_label = 'GRC Community' WHERE ride_id = ?").run(ride.id);
  assert.match((await call("POST", `/api/clubs/${host.clubId}/rides/${ride.id}/partner-links`, { cookie: host.cookie })).json().link.text, /^\*GRC Community\* invited/);
  db.prepare("UPDATE ride_groups SET organiser_label = NULL WHERE ride_id = ?").run(ride.id);
  assert.match(link.url, /^https:\/\/paceup\.example\/co\/[A-Za-z0-9_-]{12}$/);
  assert.match(link.text, /Giant Riding Club/);
  assert.match(link.text, /Pre GRC Ride/);
});

test("signed out, the link shows the activity and asks to sign in; signed in, the partner sees only its own groups", async () => {
  const out = (await call("GET", `/api/co/${link.code}`)).json().share;
  assert.equal(out.signed_in, false);
  assert.equal(out.host, "Giant Riding Club");
  assert.equal(out.state, "open");
  assert.equal(out.clubs, undefined);
  const mine = (await call("GET", `/api/co/${link.code}`, { cookie: partner.cookie })).json().share;
  assert.equal(mine.clubs.length, 1);
  assert.equal(mine.clubs[0].name, "Delhi Roadies Club");
  assert.equal(mine.clubs[0].can_post, true);
  assert.deepEqual(mine.clubs[0].groups.map((g) => g.jid).sort(), [...partnerGroups].sort(), "never the host's groups");
  // A club whose WhatsApp isn't linked yet can't post.
  const none = (await call("GET", `/api/co/${link.code}`, { cookie: outsider.cookie })).json().share;
  assert.equal(none.clubs[0].can_post, false);
  assert.equal((await call("POST", `/api/co/${link.code}`, { cookie: outsider.cookie, payload: { club_id: outsider.clubId, groups: [{ jid: partnerGroups[0] }] } })).statusCode, 409);
  // The host's own club isn't offered.
  assert.equal((await call("GET", `/api/co/${link.code}`, { cookie: host.cookie })).json().share.clubs.length, 0);
});

test("the partner posts from its own number with its own name as organiser; one going list everywhere", async () => {
  assert.equal((await call("POST", `/api/co/${link.code}`, { cookie: partner.cookie, payload: { club_id: partner.clubId, groups: [{ jid: hostGroups[0] }] } })).statusCode, 400, "not its group");
  assert.equal((await call("POST", `/api/co/${link.code}`, { cookie: partner.cookie, payload: { club_id: host.clubId, groups: [{ jid: hostGroups[1] }] } })).statusCode, 400, "not for the host's own club");
  assert.equal((await call("POST", `/api/co/${link.code}`, { cookie: outsider.cookie, payload: { club_id: partner.clubId, groups: [{ jid: partnerGroups[0] }] } })).statusCode, 403, "only that club's admins");
  const res = await call("POST", `/api/co/${link.code}`, { cookie: partner.cookie, payload: { club_id: partner.clubId, groups: [{ jid: partnerGroups[0], label: "Delhi Roadies" }] } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().added, 1);
  const queued = pending(ride.id);
  assert.deepEqual(queued.map((r) => [r.club_id, r.kind, r.group_jid]), [[partner.clubId, "ride_published", partnerGroups[0]]]);
  const before = sent.length;
  await deliverAll();
  const post = sent.slice(before);
  assert.equal(post.length, 1);
  assert.equal(post[0].clubId, partner.clubId, "sent by the partner's own number");
  assert.equal(post[0].jid, partnerGroups[0]);
  assert.match(post[0].text, /Organiser: Delhi Roadies\n/);
  assert.match(post[0].text, new RegExp(`/r/${ride.code}`), "the same link");

  // Host admins see who shares it.
  const view = (await call("GET", `/api/r/${ride.code}`, { cookie: host.cookie })).json().ride;
  assert.deepEqual(view.partners, [{ name: "Delhi Roadies Club", groups: 1 }]);
  assert.equal(view.history[0].action, "partner_added");

  // A partner club member (on its member list) joins by number; the list goes out in both clubs' groups.
  const now = new Date().toISOString();
  db.prepare("INSERT INTO club_roster (id, club_id, name, name_key, phone, source, created_at, updated_at) VALUES (?, ?, 'Ravi Partner', 'ravi partner', '919811122233', 'manual', ?, ?)").run(randomUUID(), partner.clubId, now, now);
  const join = await call("PUT", `/api/r/${ride.code}/rsvp`, { payload: { status: "going", phone: "9811122233" } });
  assert.equal(join.statusCode, 200, join.body);
  assert.ok(join.json().ride.participants.some((p) => p.name === "Ravi Partner"));
  // Someone in neither club still gets "for club members".
  const no = await call("PUT", `/api/r/${ride.code}/rsvp`, { payload: { status: "going", phone: "9899999999" } });
  assert.equal(no.json().step, "not_member");
  const lists = pending(ride.id).filter((r) => r.kind === "rider_list").map((r) => [r.club_id, r.group_jid]).sort();
  assert.deepEqual(lists, [[host.clubId, hostGroups[0]], [partner.clubId, partnerGroups[0]]].sort());
  const at = sent.length;
  await deliverAll();
  const listPosts = sent.slice(at);
  assert.equal(listPosts.length, 2);
  assert.ok(listPosts.every((m) => /2 going/.test(m.text) && /Ravi/.test(m.text)), "the same list in both");
  assert.equal(listPosts.find((m) => m.clubId === partner.clubId).jid, partnerGroups[0]);
  assert.equal(listPosts.find((m) => m.clubId === host.clubId).jid, hostGroups[0], "the host's number stays in the host's groups");
});

test("a used link belongs to that club; changes and cancelling reach the partner's groups too", async () => {
  // Another club can't take over the same link.
  const other = await registerOwner("Omar Other", "omar@example.com", "Other Club");
  const seen = (await call("GET", `/api/co/${link.code}`, { cookie: other.cookie })).json().share;
  assert.equal(seen.used_by, "Delhi Roadies Club");
  assert.equal(seen.clubs.length, 0);
  // The partner can add its second group later; a group can't be added twice.
  const more = await call("POST", `/api/co/${link.code}`, { cookie: partner.cookie, payload: { club_id: partner.clubId, groups: [{ jid: partnerGroups[0], label: "Delhi Roadies" }, { jid: partnerGroups[1] }] } });
  assert.equal(more.json().added, 1);
  assert.deepEqual(pending(ride.id).map((r) => [r.club_id, r.group_jid]), [[partner.clubId, partnerGroups[1]]]);
  await deliverAll();

  // A time change goes to every group already posted in, each from its own club's number.
  await call("PATCH", `/api/clubs/${host.clubId}/rides/${ride.id}`, { cookie: host.cookie, payload: { starts_at: inDays(4) } });
  assert.deepEqual(pending(ride.id).filter((r) => r.kind === "ride_updated").map((r) => [r.club_id, r.group_jid]).sort(),
    [[host.clubId, hostGroups[0]], [partner.clubId, partnerGroups[0]], [partner.clubId, partnerGroups[1]]].sort());
  await deliverAll();
  await call("PATCH", `/api/clubs/${host.clubId}/rides/${ride.id}`, { cookie: host.cookie, payload: { status: "cancelled" } });
  assert.equal(pending(ride.id).filter((r) => r.kind === "ride_cancelled").length, 3);
  assert.equal((await call("POST", `/api/co/${link.code}`, { cookie: partner.cookie, payload: { club_id: partner.clubId, groups: [{ jid: partnerGroups[1] }] } })).statusCode, 409);
  assert.equal((await call("GET", `/api/co/${link.code}`)).json().share.state, "cancelled");
});

test("the partner club's number keeps its own hourly cap", async () => {
  // Fill the partner's hour; its posts wait while the host's still go.
  await deliverAll();
  const hourAgo = new Date(Date.now() - 10 * 60000).toISOString();
  const add = db.prepare("INSERT INTO outbox (id, club_id, kind, status, not_before, created_at, sent_at) VALUES (?, ?, 'test', 'sent', ?, ?, ?)");
  for (let i = 0; i < 20; i++) add.run(randomUUID(), partner.clubId, hourAgo, hourAgo, hourAgo);
  const r2 = (await call("POST", `/api/clubs/${host.clubId}/rides`, { cookie: host.cookie, payload: { title: "Second", category: "running", starts_at: inDays(2), meeting_point: "Gate 1", status: "published", wa_groups: [{ jid: hostGroups[0] }] } })).json().ride;
  const l2 = (await call("POST", `/api/clubs/${host.clubId}/rides/${r2.id}/partner-links`, { cookie: host.cookie })).json().link;
  await call("POST", `/api/co/${l2.code}`, { cookie: partner.cookie, payload: { club_id: partner.clubId, groups: [{ jid: partnerGroups[0] }] } });
  const at = sent.length;
  makeDue(); await worker.tick();
  assert.deepEqual(sent.slice(at).map((m) => m.clubId), [host.clubId], "the host's post goes out");
  const waiting = pending(r2.id);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].club_id, partner.clubId);
  assert.ok(new Date(waiting[0].not_before).getTime() > Date.now(), "held back, not dropped");
});
