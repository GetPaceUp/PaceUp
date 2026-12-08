import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import crypto from "node:crypto";
import { useTempDatabase, sessionCookie, makeClient } from "./helpers.js";

const { tempDir } = useTempDatabase();
process.env.MEDIA_BASE_URL = "https://media.test";
const { buildApp } = await import("../src/server.js");
const { db } = await import("../src/db.js");
const media = await import("../src/media.js");
const { cleanPhone } = await import("../src/roster.js");
const app = await buildApp({ logger: false, authRateLimit: 1000, publicRateLimit: 1000, purgeMedia: false, sendPushes: false });
const { call, registerOwner, invite } = makeClient(app);

// Storage is the Cloudflare Worker in real life; here it's a map of key -> size.
const stored = new Map();
media.storage.head = async (key) => stored.get(key) ?? null;
media.storage.remove = async (keys) => { for (const k of keys) stored.delete(k); };

const owner = await registerOwner("Priya Sharma", "priya@example.com", "Sunrise Riders");
const clubId = owner.clubId;
const token = await invite(owner.cookie, clubId, "arjun@example.com");
const arjunRes = await call("POST", "/api/auth/register", { payload: { name: "Arjun Rao", email: "arjun@example.com", password: "strong-password-123", inviteToken: token } });
const arjun = { cookie: sessionCookie(arjunRes) };

const deviceCookie = (res) => [].concat(res.headers["set-cookie"] || []).find((c) => c.startsWith("paceup_device="))?.split(";")[0];
function listed(name, num) {
  const now = new Date().toISOString();
  db.prepare("INSERT INTO club_roster (id, club_id, name, name_key, phone, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'upload', ?, ?)")
    .run(crypto.randomUUID(), clubId, name, name.toLowerCase(), cleanPhone(num), now, now);
  return num;
}
async function activity() {
  const ride = (await call("POST", `/api/clubs/${clubId}/rides`, { cookie: owner.cookie, payload: { title: "Sunday Loop", starts_at: new Date(Date.now() + 86400000).toISOString(), meeting_point: "Gate 1", status: "published" } })).json().ride;
  return ride;
}
const startNow = (id, agoMs = 60 * 60 * 1000) => db.prepare("UPDATE rides SET starts_at = ? WHERE id = ?").run(new Date(Date.now() - agoMs).toISOString(), id);
async function upload(code, cookie, { kind = "photo", size = 5_000_000, mime = kind === "photo" ? "image/jpeg" : "video/mp4", duration = null } = {}) {
  const start = await call("POST", `/api/r/${code}/media`, { cookie, payload: { kind, mime, size, filename: "IMG_0001.JPG", duration } });
  if (start.statusCode !== 201) return start;
  stored.set(start.json().key, size);
  return call("POST", `/api/r/${code}/media/${start.json().id}/done`, { cookie });
}

test("tickets are signed with the server's Ed25519 key", () => {
  const t = media.signTicket({ ops: ["get"], keys: ["media/a/b"] });
  const [payload, sig] = t.split(".");
  const pub = crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: media.mediaPublicKey() }, format: "jwk" });
  assert.ok(crypto.verify(null, Buffer.from(payload), pub, Buffer.from(sig, "base64url")));
  const body = JSON.parse(Buffer.from(payload, "base64url").toString());
  assert.deepEqual(body.o, ["get"]);
  assert.ok(body.e > Date.now() / 1000);
  assert.equal(media.signTicket({ ops: ["get"], keys: ["x"], stable: true }), media.signTicket({ ops: ["get"], keys: ["x"], stable: true }), "view links don't change between refreshes");
});

test("no photos block before the start; the going list and admins can add after it", async () => {
  const ride = await activity();
  assert.equal((await call("GET", `/api/r/${ride.code}`)).json().ride.media, null, "hidden before it starts");

  // A phone joins with a listed number.
  const num = listed("Rahul Verma", "9800011122");
  const joined = await call("PUT", `/api/r/${ride.code}/rsvp`, { payload: { status: "going", phone: num } });
  assert.equal(joined.statusCode, 200);
  const rahul = deviceCookie(joined);
  startNow(ride.id);

  const visitor = (await call("GET", `/api/r/${ride.code}`)).json().ride.media;
  assert.equal(visitor.can_add, false, "someone who didn't join can't add");
  assert.equal(visitor.items.length, 0);

  const first = await upload(ride.code, rahul);
  assert.equal(first.statusCode, 200, first.body);
  const item = first.json().media.items[0];
  assert.equal(item.by, "Rahul Verma");
  assert.equal(item.mine, true);
  assert.ok(item.download_url.startsWith("https://media.test/o/media/"));
  assert.ok(item.download_url.includes("&dl=1"));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE ride_id = ? AND kind = 'media'").get(ride.id).n, 0, "no WhatsApp group linked in tests, so no post");

  const seen = (await call("GET", `/api/r/${ride.code}`)).json().ride.media;
  assert.equal(seen.items.length, 1, "anyone with the link sees it");
  assert.equal(seen.items[0].mine, false);
  assert.equal(seen.items[0].can_delete, false);

  // The owner (an admin who is the Lead) can add, and can delete anyone's.
  assert.equal((await upload(ride.code, owner.cookie)).statusCode, 200);
  const del = await call("DELETE", `/api/r/${ride.code}/media/${item.id}`, { cookie: owner.cookie });
  assert.equal(del.statusCode, 200);
  assert.equal(del.json().media.items.length, 1);

  // A signed-in member who didn't join can't.
  assert.equal((await call("POST", `/api/r/${ride.code}/media`, { cookie: arjun.cookie, payload: { kind: "photo", mime: "image/jpeg", size: 10 } })).statusCode, 403);
});

test("another phone proves it's on the going list with its WhatsApp number", async () => {
  const ride = await activity();
  const num = listed("Neha Kapoor", "9800022233");
  await call("PUT", `/api/r/${ride.code}/rsvp`, { payload: { status: "going", phone: num } });
  startNow(ride.id);
  const wrong = await call("POST", `/api/r/${ride.code}/media/claim`, { payload: { phone: "9800099999" } });
  assert.equal(wrong.statusCode, 403);
  const ok = await call("POST", `/api/r/${ride.code}/media/claim`, { payload: { phone: num } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().media.can_add, true);
  assert.equal(ok.json().media.me.name, "Neha Kapoor");
  const laptop = deviceCookie(ok);
  assert.equal((await upload(ride.code, laptop)).statusCode, 200);
});

test("limits: size, type, length, per person, per activity, and the 2-day window", async () => {
  const ride = await activity();
  startNow(ride.id);
  const c = owner.cookie;
  assert.equal((await upload(ride.code, c, { size: 26 * 1048576 })).statusCode, 413, "photo over 25 MB");
  assert.equal((await upload(ride.code, c, { kind: "video", size: 501 * 1048576 })).statusCode, 413, "video over 500 MB");
  assert.equal((await upload(ride.code, c, { kind: "video", size: 1000, duration: 240 })).statusCode, 413, "video over 3 minutes");
  assert.equal((await upload(ride.code, c, { mime: "application/pdf" })).statusCode, 400);
  for (let i = 0; i < 5; i++) assert.equal((await upload(ride.code, c, { kind: "video", size: 1000, duration: 30 })).statusCode, 200);
  assert.equal((await upload(ride.code, c, { kind: "video", size: 1000 })).statusCode, 409, "6th video");

  // Lying about the size: the stored file is bigger than promised.
  const start = await call("POST", `/api/r/${ride.code}/media`, { cookie: c, payload: { kind: "photo", mime: "image/jpeg", size: 100 } });
  stored.set(start.json().key, 5000);
  assert.equal((await call("POST", `/api/r/${ride.code}/media/${start.json().id}/done`, { cookie: c })).statusCode, 413);

  // Per activity: 3 GB.
  db.prepare("UPDATE ride_media SET size = ? WHERE ride_id = ? AND status = 'ready'").run(Math.ceil(3 * 1024 ** 3 / 5), ride.id);
  assert.equal((await upload(ride.code, c, { size: 1_000_000 })).statusCode, 409, "activity full");
  assert.equal((await call("GET", `/api/r/${ride.code}`, { cookie: c })).json().ride.media.paused, true);

  // Uploads close 1 day after the start; what's there can still be downloaded.
  startNow(ride.id, 25 * 60 * 60 * 1000);
  const late = await call("GET", `/api/r/${ride.code}`, { cookie: c });
  assert.equal(late.json().ride.media.can_add, false);
  assert.equal(late.json().ride.media.items.length, 5);
});

test("files are removed from storage 1 day after upload", async () => {
  const ride = await activity();
  startNow(ride.id);
  const res = await upload(ride.code, owner.cookie);
  const id = res.json().media.items[0].id;
  const key = `media/${ride.id}/${id}`;
  assert.ok(stored.has(key));
  await media.purgeMedia();
  assert.ok(stored.has(key));
  await media.purgeMedia(Date.now() + media.KEEP_MS + 1000);
  assert.equal(stored.has(key), false);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ride_media WHERE id = ?").get(id).n, 0);
});

test("HEIC photos get a JPEG preview link and ticket; JPEGs don't", async () => {
  const ride = await activity();
  startNow(ride.id);
  const start = await call("POST", `/api/r/${ride.code}/media`, { cookie: owner.cookie, payload: { kind: "photo", mime: "image/heic", size: 3_000_000, filename: "IMG_1.HEIC" } });
  assert.equal(start.statusCode, 201);
  assert.ok(start.json().view_key.endsWith(".v.jpg"));
  stored.set(start.json().key, 3_000_000);
  const done = await call("POST", `/api/r/${ride.code}/media/${start.json().id}/done`, { cookie: owner.cookie });
  assert.ok(done.json().media.items[0].view_url.includes(".v.jpg"));
  const plain = await upload(ride.code, owner.cookie);
  assert.equal(plain.json().media.items.find((i) => i.mime === "image/jpeg")?.view_url ?? null, null);
});

test("the public key is served for the storage Worker", async () => {
  const res = await call("GET", "/api/media/key");
  assert.equal(res.json().key, media.mediaPublicKey());
});

test.after(async () => { await app.close(); rmSync(tempDir, { recursive: true, force: true }); });
