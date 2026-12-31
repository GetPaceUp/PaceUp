import test from "node:test";
import assert from "node:assert/strict";
import { rmSync, mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { useTempDatabase, makeClient } from "./helpers.js";

const { tempDir } = useTempDatabase();
process.env.APP_BASE_URL = "https://paceup.example";
const { buildApp } = await import("../src/server.js");
const { db } = await import("../src/db.js");
const { WhatsAppWorker } = await import("../src/whatsapp/worker.js");
const { calendarFile } = await import("../src/recap.js");
const app = await buildApp({ logger: false, authRateLimit: 1000, publicRateLimit: 1000 });
const { call, registerOwner } = makeClient(app);
const worker = new WhatsAppWorker({ adapter: {}, dataDir: mkdtempSync(join(tmpdir(), "wa-")), log: {}, sendGapMs: [0, 1] });

const owner = await registerOwner("Priya Sharma", "priya@example.com", "Sunrise Club");
const other = await registerOwner("Bala Owner", "bala@example.com", "Other Club");
const clubId = owner.clubId;
const now = new Date().toISOString();
const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
function activity({ starts_at = ago(20), status = "published", km = 21, going = 0, noShows = 0, midway = 0 } = {}) {
  const id = randomUUID(), code = randomUUID().slice(0, 12);
  db.prepare("INSERT INTO rides (id, club_id, share_code, title, starts_at, meeting_point, distance_km, status, wa_group_jid, meeting_point_2, meeting_at_2, organiser_id, created_by, created_at, updated_at) VALUES (?, ?, ?, 'Year-end 21K', ?, 'Gate 2', ?, ?, 'g1@g.us', ?, ?, ?, ?, ?, ?)")
    .run(id, clubId, code, starts_at, km, status, midway ? "Bridge" : null, midway ? starts_at : null, owner.user.id, owner.user.id, now, now);
  for (let i = 0; i < going; i++) db.prepare("INSERT INTO ride_rsvps (id, ride_id, participant_name, status, no_show, join_point, created_at, updated_at) VALUES (?, ?, ?, 'going', ?, ?, ?, ?)")
    .run(randomUUID(), id, `Person ${i}`, i < noShows ? 1 : 0, i >= going - midway ? 2 : 1, now, now);
  return { id, code };
}
const post = (ride, who = owner, payload = {}) => call("POST", `/api/clubs/${clubId}/rides/${ride.id}/recap`, { cookie: who.cookie, payload });
const view = async (ride, who) => (await call("GET", `/api/r/${ride.code}`, { cookie: who?.cookie })).json().ride;

test("admins see who came and the distance together; visitors don't", async () => {
  const ride = activity({ going: 5, noShows: 1 });
  assert.deepEqual((await view(ride, owner)).recap, { came: 4, km: 84 });
  assert.equal((await view(ride)).recap, undefined, "the difference would give away no-shows");
  assert.equal((await view(activity({ going: 3, midway: 1 }), owner)).recap.km, null, "someone joined midway, so the total isn't known");
  assert.equal((await view(activity({ starts_at: new Date(Date.now() + 3600000).toISOString(), going: 2 }), owner)).recap, undefined, "not before it starts");
});

test("the recap posts once to the activity's group, from its own club only", async () => {
  const ride = activity({ going: 5, noShows: 1 });
  assert.equal((await post(ride)).statusCode, 409, "needs the club number connected");
  db.prepare("INSERT INTO whatsapp_connections (club_id, desired, status, group_jid, allowed_groups_json, groups_json, updated_at) VALUES (?, 'on', 'connected', 'g1@g.us', '[\"g1@g.us\"]', '[{\"jid\":\"g1@g.us\",\"name\":\"Main\",\"size\":9}]', ?)").run(clubId, now);
  assert.notEqual((await post(ride, other)).statusCode, 200);
  assert.equal((await post(ride, owner, { poster_id: randomUUID() })).statusCode, 400, "a picture must be this club's finished upload");
  assert.equal((await post(ride)).statusCode, 200);
  assert.equal((await post(ride)).statusCode, 409, "a double tap doesn't post twice");
  const [row] = db.prepare("SELECT * FROM outbox WHERE ride_id = ? AND kind = 'regulars'").all(ride.id);
  assert.equal(row.group_jid, "g1@g.us");
  const { text } = worker.buildText(row);
  assert.match(text, /\*Year-end 21K\*\n4 of us showed up\. 84 km together\.\n\nhttps:\/\/paceup\.example\/r\//);
  assert.doesNotMatch(text, /no-show/i);
  assert.equal((await post(activity({ going: 0 }))).statusCode, 409, "nobody came");
  assert.equal((await post(activity({ going: 2, status: "cancelled" }))).statusCode, 409);
});

test("the calendar file has the start, place and link, and works signed out", async () => {
  const ride = activity({ starts_at: "2027-01-03T00:15:00.000Z", going: 1, midway: 1 });
  const res = await call("GET", `/api/r/${ride.code}/calendar.ics`);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"], /^text\/calendar/);
  assert.match(res.body, /DTSTART:20270103T001500Z\r\nDTEND:20270103T021500Z\r\nSUMMARY:Year-end 21K\r\nLOCATION:Gate 2\r\n/);
  assert.match((await call("GET", `/api/r/${ride.code}/calendar.ics?point=2`)).body, /LOCATION:Bridge/);
  assert.equal((await call("GET", `/api/r/${activity({ status: "draft" }).code}/calendar.ics`)).statusCode, 404);
  assert.equal((await call("GET", "/api/r/nothere123/calendar.ics")).statusCode, 404);
  const tricky = calendarFile({ share_code: "x", title: "Run, then; coffee\nBEGIN:VEVENT " + "é".repeat(80), starts_at: now, meeting_point: "A", updated_at: now });
  assert.match(tricky, /SUMMARY:Run\\, then\\; coffee\\nBEGIN:VEVENT/);
  assert.ok(tricky.split("\r\n").every((l) => Buffer.byteLength(l) <= 75));
});

test.after(async () => { await app.close(); db.close(); rmSync(tempDir, { recursive: true, force: true }); });
