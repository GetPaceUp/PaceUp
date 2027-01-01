import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { useTempDatabase, sessionCookie, makeClient } from "./helpers.js";

process.env.APP_BASE_URL = "https://paceup.example";
process.env.PACEUP_TIMEZONE = "Asia/Kolkata";
useTempDatabase();
const { buildApp } = await import("../src/server.js");
const { db } = await import("../src/db.js");
const { riderListText } = await import("../src/whatsapp/messages.js");
const { participants, directPeople, meetSummary } = await import("../src/rides.js");
const { cameCount } = await import("../src/recap.js");
const app = await buildApp({ logger: false, authRateLimit: 1000, publicRateLimit: 1000 });
const { call, registerOwner, invite } = makeClient(app);

const owner = await registerOwner("Priya Sharma", "priya@example.com", "Sunrise Riders");
const clubId = owner.clubId;
const join = async (name, email) => {
  const token = await invite(owner.cookie, clubId, email);
  const res = await call("POST", "/api/auth/register", { payload: { name, email, password: "strong-password-123", inviteToken: token } });
  return { cookie: sessionCookie(res) };
};
const arjun = await join("Arjun Rao", "arjun@example.com");
const meera = await join("Meera Iyer", "meera@example.com");

const start = Date.now() + 3 * 86400000;
const iso = (ms) => new Date(ms).toISOString();
const base = { title: "Hello 2027", starts_at: iso(start), meeting_point: "Sector 59 Park", status: "published",
  meeting_point_2: "GCR Crossing", meeting_at_2: iso(start + 30 * 60000), meet_point: "Bikers Barn", meet_at: iso(start + 90 * 60000), meet_map_url: "https://maps.app.goo.gl/barn" };
const make = async (extra = {}) => (await call("POST", `/api/clubs/${clubId}/rides`, { cookie: owner.cookie, payload: { ...base, ...extra } })).json().ride;
const rsvp = (code, cookie, payload) => call("PUT", `/api/r/${code}/rsvp`, { cookie, payload: { status: "going", ...payload } });

test("a meet-up place needs a time after the start, and clearing it clears the rest", async () => {
  const bad = await call("POST", `/api/clubs/${clubId}/rides`, { cookie: owner.cookie, payload: { ...base, meet_at: null } });
  assert.equal(bad.statusCode, 400);
  const early = await call("POST", `/api/clubs/${clubId}/rides`, { cookie: owner.cookie, payload: { ...base, meet_at: iso(start - 60000) } });
  assert.equal(early.statusCode, 400);
  const ride = await make();
  assert.equal(ride.meet.point, "Bikers Barn");
  const cleared = await call("PATCH", `/api/clubs/${clubId}/rides/${ride.id}`, { cookie: owner.cookie, payload: { meet_point: "" } });
  assert.equal(cleared.json().ride.meet, null);
  assert.equal(db.prepare("SELECT meet_at FROM rides WHERE id = ?").get(ride.id).meet_at, null);
});

test("add the place to a published activity: people who joined stay; family counts under a member; direct people stay off the going list", async () => {
  const plain = await make({ meet_point: null, meet_at: null, meet_map_url: null });
  assert.equal(plain.meet, null);
  await rsvp(plain.code, arjun.cookie, {});
  const added = await call("PATCH", `/api/clubs/${clubId}/rides/${plain.id}`, { cookie: owner.cookie, payload: { meet_point: "Bikers Barn", meet_at: base.meet_at } });
  assert.equal(added.statusCode, 200);
  assert.equal(added.json().ride.participants.length, 2, "the lead and Arjun are kept");

  // Arjun rides and his family drives there.
  let res = await rsvp(plain.code, arjun.cookie, { at_meet: true, guests: 3 });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ride.my_rsvp.guests, 3);
  // Meera only comes straight there, with one more.
  res = await rsvp(plain.code, meera.cookie, { riding: false, guests: 1 });
  assert.equal(res.statusCode, 200);
  const view = res.json().ride;
  assert.equal(view.going_count, 2, "going counts those on the list only");
  assert.deepEqual(view.participants.map((p) => [p.name, p.guests]), [["Priya Sharma", 0], ["Arjun Rao", 3]]);
  assert.deepEqual(view.meet.direct.map((p) => [p.name, p.guests]), [["Meera Iyer", 1]]);
  assert.equal(view.meet.expected, 2 + 3 + 1 + 1, "riders + family + the person straight there + their guest");
  assert.equal(view.my_rsvp.riding, false);

  // Guests only count at the meet-up place; a rider without it keeps none.
  res = await rsvp(plain.code, arjun.cookie, { at_meet: false });
  assert.equal(res.json().ride.my_rsvp.guests, 0);
  // Capacity is for the going list only.
  await call("PATCH", `/api/clubs/${clubId}/rides/${plain.id}`, { cookie: owner.cookie, payload: { capacity: 2 } });
  const third = await join("Late Joiner", "late@example.com");
  assert.equal((await rsvp(plain.code, third.cookie, { riding: false })).statusCode, 200, "straight-there people don't take a spot");
  assert.equal((await rsvp(plain.code, third.cookie, { riding: true })).statusCode, 409, "but moving onto the list is full");
  // Dropping out removes them.
  res = await call("PUT", `/api/r/${plain.code}/rsvp`, { cookie: meera.cookie, payload: { status: "cancelled" } });
  assert.equal(res.json().ride.meet.direct.some((p) => p.name === "Meera Iyer"), false);
  // Removing the place takes family counts away and drops the straight-there people.
  await call("PATCH", `/api/clubs/${clubId}/rides/${plain.id}`, { cookie: owner.cookie, payload: { meet_point: null } });
  assert.equal(directPeople(plain.id).length, 0);
});

test("no meet-up place: the straight-there choice is refused", async () => {
  const plain = await make({ meet_point: null, meet_at: null });
  assert.equal((await rsvp(plain.code, arjun.cookie, { riding: false })).statusCode, 400);
  assert.equal((await rsvp(plain.code, arjun.cookie, { guests: 2 })).json().ride.my_rsvp.guests, 0, "guests are ignored without a place");
});

test("after the start, only the meet-up place stays open, until its time", async () => {
  // Started 2 hours ago; the meet-up is in 30 minutes.
  const now = Date.now();
  const ride = await make({ starts_at: iso(now + 86400000), meet_at: iso(now + 86400000 + 3600000), meeting_point_2: null, meeting_at_2: null });
  db.prepare("UPDATE rides SET starts_at = ?, meet_at = ? WHERE id = ?").run(iso(now - 2 * 3600000), iso(now + 30 * 60000), ride.id);
  const open = await call("GET", `/api/r/${ride.code}`, { cookie: arjun.cookie });
  assert.equal(open.json().ride.joining_open, true);
  assert.equal(open.json().ride.riding_open, false);
  assert.equal((await rsvp(ride.code, arjun.cookie, {})).statusCode, 409, "can't join the going list any more");
  assert.equal((await rsvp(ride.code, arjun.cookie, { riding: false, guests: 2 })).statusCode, 200);
  db.prepare("UPDATE rides SET meet_at = ? WHERE id = ?").run(iso(now - 60000), ride.id);
  assert.equal((await rsvp(ride.code, meera.cookie, { riding: false })).statusCode, 409, "closed once the meet-up time has passed");
});

test("straight-there people and family are left out of came, regulars and no-show counts", async () => {
  const ride = await make();
  await rsvp(ride.code, arjun.cookie, { at_meet: true, guests: 2 });
  await rsvp(ride.code, meera.cookie, { riding: false });
  assert.equal(cameCount(ride.id), 2, "the lead and Arjun; not Meera, not guests");
  assert.equal(participants(ride.id).length, 2);
  assert.equal(meetSummary(db.prepare("SELECT * FROM rides WHERE id = ?").get(ride.id)).expected, 2 + 2 + 1);
});

test("the WhatsApp post shows the place and one 'expected' number, with names and family counts", () => {
  const ride = { title: "Hello 2027", category: "cycling", starts_at: "2027-01-02T01:00:00Z", meeting_point: "Sector 59 Park",
    meet_point: "Bikers Barn", meet_at: "2027-01-02T02:30:00Z", meet_map_url: "https://maps.app.goo.gl/barn",
    club_name: "Folks On Forks", share_code: "abc123", organiser_name: "Amit Daga", organiser_id: "u1" };
  ride.meet_info = { expected: 9, direct: [{ id: "d1", name: "Meera Iyer", guests: 1 }, { id: "d2", name: "Sanjay Kapoor", guests: 0 }] };
  const riders = [{ id: "u1", user_id: "u1", name: "Amit Daga", join_point: 1, guests: 0 }, { id: "u2", user_id: "u2", name: "Rahul Verma", join_point: 1, guests: 3 }];
  const text = riderListText(ride, riders, null);
  assert.match(text, /\n🎉 Family & friends: Bikers Barn · 8:00 AM\n🗺️ https:\/\/maps\.app\.goo\.gl\/barn\n/);
  assert.match(text, /\*2 going\*\n1\. Amit D\. \(lead\)\n2\. Rahul V\. \+3\n\n\*Bikers Barn · 8:00 AM · 9 expected\*\nComing straight there:\n1\. Meera I\. \+1\n2\. Sanjay K\.\n\nNo need to copy/);
  assert.doesNotMatch(text.split("\n").slice(-12).join("\n"), /riding|riders/);
});
