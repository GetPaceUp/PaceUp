import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import crypto from "node:crypto";
import { useTempDatabase, makeClient } from "./helpers.js";

const { tempDir } = useTempDatabase();
process.env.PACEUP_TIMEZONE = "Asia/Kolkata";
const { buildApp } = await import("../src/server.js");
const { db } = await import("../src/db.js");
const { queueMediaPrompts, DAILY_CAP } = await import("../src/media-prompts.js");
const app = await buildApp({ logger: false, authRateLimit: 1000, publicRateLimit: 1000, purgeMedia: false, sendPushes: false });
const { call, registerOwner } = makeClient(app);
const owner = await registerOwner("Priya Sharma", "priya@example.com", "Sunrise Riders");
const clubId = owner.clubId;
db.prepare("INSERT INTO whatsapp_connections (club_id, desired, status, phone, updated_at) VALUES (?, 'on', 'connected', '919800000001', ?)").run(clubId, new Date().toISOString());
const now = Date.parse("2026-12-08T06:30:00Z"); // 12:00 in India: not night
const noon = (offsetH) => new Date(now - offsetH * 3600e3).toISOString();

let phoneSeq = 0;
async function ride(startedHoursAgo, people, { marked = [] } = {}) {
  const r = (await call("POST", `/api/clubs/${clubId}/rides`, { cookie: owner.cookie, payload: { title: "Sunday Loop", starts_at: new Date(Date.now() + 86400e3).toISOString(), meeting_point: "Gate", status: "published" } })).json().ride;
  db.prepare("DELETE FROM ride_rsvps WHERE ride_id = ?").run(r.id);
  db.prepare("UPDATE rides SET starts_at = ?, media_prompt_at = NULL WHERE id = ?").run(noon(startedHoursAgo), r.id);
  people.forEach((name, i) => {
    const t = new Date().toISOString();
    let row = db.prepare("SELECT id FROM club_roster WHERE club_id = ? AND name_key = ?").get(clubId, name.toLowerCase());
    if (!row) { row = { id: crypto.randomUUID() }; db.prepare("INSERT INTO club_roster (id, club_id, name, name_key, phone, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'upload', ?, ?)").run(row.id, clubId, name, name.toLowerCase(), `9811${String(++phoneSeq).padStart(6, "0")}`, t, t); }
    const rid = row.id;
    db.prepare("INSERT INTO ride_rsvps (id, ride_id, roster_id, participant_name, status, join_point, no_show, created_at, updated_at) VALUES (?, ?, ?, ?, 'going', 1, ?, ?, ?)").run(crypto.randomUUID(), r.id, rid, name, marked.includes(name) ? 1 : 0, t, t);
  });
  return r;
}
const direct = () => db.prepare("SELECT * FROM whatsapp_direct WHERE kind = 'media' ORDER BY not_before").all();
const clear = () => db.prepare("DELETE FROM whatsapp_direct").run();

test("fewer than 10 present: one private message each, paced, with the link and their first name", async () => {
  const r = await ride(5, ["Rahul Verma", "Neha Kapoor", "Anurag P"]);
  assert.equal(queueMediaPrompts(now), 3);
  const rows = direct();
  assert.equal(rows.length, 3);
  assert.ok(rows[0].text.startsWith("Hi Rahul!"));
  assert.ok(rows[0].text.includes(`/r/${r.code}/photos`));
  assert.ok(rows[0].text.endsWith("Kept for 1 day only."));
  assert.ok(!/STOP/i.test(rows[0].text));
  const gaps = rows.slice(1).map((x, i) => new Date(x.not_before) - new Date(rows[i].not_before));
  assert.ok(gaps.every((g) => g >= 54000 && g <= 81000), `about a minute apart: ${gaps}`);
  assert.equal(queueMediaPrompts(now), 0, "once per activity");
  assert.equal(direct().length, 3);
  clear();
});

test("not before 4 hours after the start, and never at night", async () => {
  await ride(3, ["A One"]);
  assert.equal(queueMediaPrompts(now), 0);
  clear();
  await ride(5, ["B Two"]);
  assert.equal(queueMediaPrompts(Date.parse("2026-12-08T17:00:00Z")), 0, "22:30 in India waits");
  assert.equal(queueMediaPrompts(now), 1, "and goes in the morning");
  clear();
});

test("marked no-shows are left out; unmarked means everyone who joined", async () => {
  await ride(5, ["Rahul Verma", "Neha Kapoor", "Vikram J"], { marked: ["Vikram J"] });
  assert.equal(queueMediaPrompts(now), 2);
  assert.deepEqual(direct().map((r) => r.text.split("!")[0]).sort(), ["Hi Neha", "Hi Rahul"]);
  clear();
  await ride(5, ["Rahul Verma", "Neha Kapoor"]);
  assert.equal(queueMediaPrompts(now), 2);
  clear();
});

test("10 or more present: one group post, no private messages", async () => {
  const names = Array.from({ length: 10 }, (_, i) => `Rider ${String.fromCharCode(65 + i)}`);
  const r = await ride(5, names);
  db.prepare("UPDATE rides SET wa_group_jid = '120363@g.us' WHERE id = ?").run(r.id);
  db.prepare("UPDATE whatsapp_connections SET group_jid = '120363@g.us', allowed_groups_json = ? WHERE club_id = ?").run(JSON.stringify(["120363@g.us"]), clubId);
  assert.equal(queueMediaPrompts(now), 1);
  assert.equal(direct().length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE ride_id = ? AND kind = 'media'").get(r.id).n, 1);
  // Ten present but marked no-shows brings it under 10: private messages again.
  const r2 = await ride(5, names, { marked: ["Rider A", "Rider B"] });
  assert.equal(queueMediaPrompts(now), 8);
  assert.equal(direct().length, 8);
  clear();
});

test("people who already added something are skipped; cancelled activities get nothing; old ones are not chased", async () => {
  const r = await ride(5, ["Rahul Verma", "Neha Kapoor"]);
  const rsvp = db.prepare("SELECT id FROM ride_rsvps WHERE ride_id = ? ORDER BY rowid").get(r.id).id;
  db.prepare("INSERT INTO ride_media (id, ride_id, kind, mime, filename, size, uploader_key, uploader_name, status, created_at, expires_at) VALUES (?, ?, 'photo', 'image/jpeg', 'a.jpg', 10, ?, 'Rahul', 'ready', ?, ?)")
    .run(crypto.randomUUID(), r.id, `r:${rsvp}`, new Date().toISOString(), new Date(Date.now() + 86400e3).toISOString());
  assert.equal(queueMediaPrompts(now), 1);
  clear();
  const c = await ride(5, ["Cancelled Cat"]);
  db.prepare("UPDATE rides SET status = 'cancelled' WHERE id = ?").run(c.id);
  assert.equal(queueMediaPrompts(now), 0);
  await ride(22, ["Old Timer"]);
  assert.equal(queueMediaPrompts(now), 0);
  assert.equal(direct().length, 0);
});

test("a number sends at most 30 of these a day: the rest wait", async () => {
  clear();
  for (let k = 0; k < 4; k++) await ride(5, Array.from({ length: 9 }, (_, i) => `P${k}${String.fromCharCode(65 + i)}`));
  queueMediaPrompts(now);
  const rows = direct();
  const within = rows.filter((r) => new Date(r.not_before) < now + 20 * 3600e3);
  assert.ok(within.length <= DAILY_CAP, `${within.length} within a day`);
});

test.after(async () => { await app.close(); rmSync(tempDir, { recursive: true, force: true }); });
