import test from "node:test";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { useTempDatabase, makeClient } from "./helpers.js";

const { tempDir } = useTempDatabase();
process.env.MEDIA_BASE_URL = "https://media.test";
const { buildApp } = await import("../src/server.js");
const { db } = await import("../src/db.js");
const media = await import("../src/media.js");
const posters = await import("../src/posters.js");
const { fitCaption } = await import("../src/whatsapp/messages.js");
const app = await buildApp({ logger: false, authRateLimit: 1000, publicRateLimit: 1000, purgeMedia: false, sendPushes: false });
const { call, registerOwner } = makeClient(app);

const stored = new Map();
media.storage.head = async (key) => stored.get(key) ?? null;
media.storage.remove = async (keys) => { for (const k of keys) stored.delete(k); };

const owner = await registerOwner("Priya Sharma", "priya@example.com", "Sunrise Riders");
const clubId = owner.clubId;
const body = (extra = {}) => ({ title: "Sunday Loop", starts_at: new Date(Date.now() + 86400000).toISOString(), meeting_point: "Gate 1", status: "published", ...extra });
async function uploadPoster(size = 200_000) {
  const start = await call("POST", `/api/clubs/${clubId}/posters`, { cookie: owner.cookie, payload: { size } });
  if (start.statusCode !== 201) return start;
  stored.set(start.json().key, size);
  const done = await call("POST", `/api/clubs/${clubId}/posters/${start.json().id}/done`, { cookie: owner.cookie });
  return { statusCode: done.statusCode, id: start.json().id, key: start.json().key, base: start.json().base, ticket: start.json().ticket };
}

test("an admin uploads a poster, attaches it, and the page gets a signed link", async () => {
  const p = await uploadPoster();
  assert.equal(p.statusCode, 200);
  assert.match(p.key, new RegExp(`^media/${clubId}/${p.id}$`), "key shape the storage Worker accepts");
  const made = await call("POST", `/api/clubs/${clubId}/rides`, { cookie: owner.cookie, payload: body({ poster_id: p.id }) });
  assert.equal(made.statusCode, 201, made.body);
  const ride = made.json().ride;
  assert.equal(ride.poster_id, p.id);
  const page = (await call("GET", `/api/r/${ride.code}`)).json().ride;
  assert.match(page.poster_url, new RegExp(`^https://media.test/o/${p.key}\\?t=`));
  assert.equal(page.poster_id, undefined, "visitors don't get the id");
  // Remove it.
  const removed = await call("PATCH", `/api/clubs/${clubId}/rides/${ride.id}`, { cookie: owner.cookie, payload: { poster_id: null } });
  assert.equal(removed.json().ride.poster_url, null);
});

test("a poster must be a finished upload of this club, and small", async () => {
  assert.equal((await call("POST", `/api/clubs/${clubId}/rides`, { cookie: owner.cookie, payload: body({ poster_id: crypto.randomUUID() }) })).statusCode, 400);
  assert.equal((await call("POST", `/api/clubs/${clubId}/posters`, { cookie: owner.cookie, payload: { size: 50_000_000 } })).statusCode, 413);
  const start = await call("POST", `/api/clubs/${clubId}/posters`, { cookie: owner.cookie, payload: { size: 1000 } });
  assert.equal((await call("POST", `/api/clubs/${clubId}/posters/${start.json().id}/done`, { cookie: owner.cookie })).statusCode, 409, "nothing uploaded yet");
  assert.equal((await call("POST", `/api/clubs/${clubId}/rides`, { cookie: owner.cookie, payload: body({ poster_id: start.json().id }) })).statusCode, 400, "unfinished");
  assert.equal((await call("POST", `/api/clubs/${clubId}/posters`, { payload: { size: 1000 } })).statusCode, 401, "signed in only");
});

test("posters are removed 2 days after the activity starts; unused ones after a day", async () => {
  const p = await uploadPoster();
  const ride = (await call("POST", `/api/clubs/${clubId}/rides`, { cookie: owner.cookie, payload: body({ poster_id: p.id }) })).json().ride;
  const loose = await uploadPoster();
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  db.prepare("UPDATE rides SET starts_at = ? WHERE id = ?").run(ago(47 * 3600 * 1000), ride.id);
  await posters.purgePosters();
  assert.ok(stored.has(p.key), "kept inside the 2 days");
  assert.ok(stored.has(loose.key), "a fresh unused upload is kept for now");
  db.prepare("UPDATE rides SET starts_at = ? WHERE id = ?").run(ago(49 * 3600 * 1000), ride.id);
  db.prepare("UPDATE posters SET created_at = ? WHERE id = ?").run(ago(25 * 3600 * 1000), loose.id);
  await posters.purgePosters();
  assert.equal(stored.has(p.key), false);
  assert.equal(stored.has(loose.key), false);
  const page = (await call("GET", `/api/r/${ride.code}`)).json().ride;
  assert.equal(page.poster_url, null);
  assert.equal(db.prepare("SELECT poster_id FROM rides WHERE id = ?").get(ride.id).poster_id, null);
});

test("a long list is trimmed to fit a picture caption", () => {
  const names = Array.from({ length: 60 }, (_, i) => `${i + 1}. Person${i} Name${i}.`);
  const text = ["🚴 *Sunday Pathways Ride*", "Sat 21 Nov", "👇 *Tap the link to join or drop out.*", "https://getpaceup.com/r/abc", "*60 going*", "*Xavier's · 5:45 AM (60)*", ...names, "", "No need to copy/paste this list, it updates itself."].join("\n");
  const out = fitCaption(text);
  assert.ok(out.length <= 1024, `${out.length}`);
  assert.match(out, /\*\+\d+ more\. Full list on the link\.\*\nNo need to copy\/paste this list, it updates itself\.$/);
  assert.match(out, /\*60 going\*/);
  assert.equal(fitCaption("short"), "short");
});

test.after(async () => { await app.close(); db.close(); rmSync(tempDir, { recursive: true, force: true }); });
