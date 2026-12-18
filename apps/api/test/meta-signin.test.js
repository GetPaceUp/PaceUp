import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { useTempDatabase, makeClient } from "./helpers.js";

useTempDatabase();
Object.assign(process.env, { META_WA_PHONE_ID: "123", META_WA_TOKEN: "tok", META_WA_APP_SECRET: "appsecret", META_WA_VERIFY_TOKEN: "verify-me", META_WA_NUMBER: "+91 98765 00000" });
const { buildApp } = await import("../src/server.js");
const { db } = await import("../src/db.js");
const { handleIncoming } = await import("../src/meta-signin.js");
const app = await buildApp({ logger: false, authRateLimit: 1000 });
const { call } = makeClient(app);

const sent = [];
const send = async (to, text) => { sent.push({ to, text }); return true; };
const codeOf = () => sent.at(-1).text.match(/\*(\d{6})\*/)[1];
const wa = async () => (await call("POST", "/api/auth/otp/wa-start")).json();

test("config says Meta sign-in is on and the start link points at PaceUp's number", async () => {
  assert.deepEqual((await call("GET", "/api/auth/otp/config")).json(), { meta: true });
  const t = await wa();
  assert.match(t.token, /^[A-Z2-9]{8}$/);
  assert.equal(t.url, `https://wa.me/919876500000?text=${encodeURIComponent(`LOGIN ${t.token}`)}`);
});

test("sending LOGIN <token> proves the phone, gets a code back, and signs a new person up", async () => {
  const t = await wa();
  assert.deepEqual((await call("GET", `/api/auth/otp/wa-status?token=${t.token}`)).json(), { state: "waiting" });
  await handleIncoming("919811991191", `LOGIN ${t.token}`, { send });
  assert.equal(sent.at(-1).to, "919811991191");
  assert.deepEqual((await call("GET", `/api/auth/otp/wa-status?token=${t.token}`)).json(), { state: "sent", phone_tail: "91191" });
  assert.equal(db.prepare("SELECT sent_via FROM login_codes WHERE phone = '919811991191'").get().sent_via, "meta");
  const wrong = await call("POST", "/api/auth/otp/verify", { payload: { loginToken: t.token, code: "000000" } });
  assert.equal(wrong.statusCode, 400);
  const first = await call("POST", "/api/auth/otp/verify", { payload: { loginToken: t.token, code: codeOf() } });
  assert.equal(first.statusCode, 200);
  assert.equal(first.json().needs_signup, true);
  const done = await call("POST", "/api/auth/otp/verify", { payload: { loginToken: t.token, code: codeOf(), name: "Meta Person" } });
  assert.equal(done.statusCode, 201, done.body);
  assert.equal(db.prepare("SELECT phone FROM users WHERE name = 'Meta Person'").get().phone, "919811991191");
});

test("a token works once, and an unknown or expired one gets a friendly reply and no code", async () => {
  const t = await wa();
  await handleIncoming("919700000001", `LOGIN ${t.token}`, { send });
  const before = sent.length;
  await handleIncoming("919700000002", `LOGIN ${t.token}`, { send });
  assert.match(sent.at(-1).text, /expired/);
  assert.equal(sent.at(-1).to, "919700000002");
  assert.equal(sent.length, before + 1);
  await handleIncoming("919700000003", "LOGIN ABCDEFGH", { send });
  assert.match(sent.at(-1).text, /expired/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM login_codes WHERE phone IN ('919700000002','919700000003')").get().n, 0);
});

test("other messages are ignored, and a token can't sign in until someone has messaged with it", async () => {
  const before = sent.length;
  await handleIncoming("919700000009", "hello there", { send });
  assert.equal(sent.length, before);
  const t = await wa();
  const res = await call("POST", "/api/auth/otp/verify", { payload: { loginToken: t.token, code: "123456" } });
  assert.equal(res.statusCode, 400);
});

test("asking too fast frees the token so they can try again", async () => {
  const t1 = await wa();
  await handleIncoming("919600000001", `LOGIN ${t1.token}`, { send });
  const t2 = await wa();
  await handleIncoming("919600000001", `LOGIN ${t2.token}`, { send });
  assert.match(sent.at(-1).text, /wait a minute/);
  assert.equal((await call("GET", `/api/auth/otp/wa-status?token=${t2.token}`)).json().state, "waiting");
});

test("when Meta can't send, the code goes out through the PaceUp Admin's linked number", async () => {
  const { registerOwner } = makeClient(app);
  const boss = await registerOwner("Boss", "boss@example.com", "House Club");
  db.prepare("UPDATE users SET platform_role = 'super_admin' WHERE id = ?").run(boss.user.id);
  db.prepare("INSERT INTO whatsapp_connections (club_id, desired, status, phone, last_seen_at, updated_at) VALUES (?, 'on', 'connected', '919811991191', ?, ?)").run(boss.clubId, new Date().toISOString(), new Date().toISOString());
  const t = await wa();
  await handleIncoming("919500000001", `LOGIN ${t.token}`, { send: async () => false });
  assert.match(db.prepare("SELECT text FROM whatsapp_direct WHERE to_phone = '919500000001'").get().text, /is your PaceUp code/);
});

test("the webhook needs Meta's verify token and a valid signature", async () => {
  assert.equal((await call("GET", "/api/meta/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42")).statusCode, 403);
  const ok = await call("GET", "/api/meta/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42");
  assert.equal(ok.statusCode, 200); assert.equal(ok.body, "42");
  const body = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: "919400000001", type: "text", text: { body: "hi" } }] } }] }] });
  const post = (sig) => app.inject({ method: "POST", url: "/api/meta/webhook", payload: body, headers: { "content-type": "application/json", ...(sig ? { "x-hub-signature-256": sig } : {}) } });
  assert.equal((await post()).statusCode, 403);
  assert.equal((await post("sha256=" + "0".repeat(64))).statusCode, 403);
  assert.equal((await post("sha256=" + createHmac("sha256", "appsecret").update(body).digest("hex"))).statusCode, 200);
});

test("Echo can forward with a shared secret instead, and no app secret is needed", async () => {
  process.env.META_FORWARD_SECRET = "echo-shared-secret";
  const body = JSON.stringify({ entry: [] });
  const post = (auth) => app.inject({ method: "POST", url: "/api/meta/webhook", payload: body, headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) } });
  assert.equal((await post("Bearer wrong")).statusCode, 403);
  assert.equal((await post("Bearer echo-shared-secret")).statusCode, 200);
  delete process.env.META_WA_APP_SECRET; delete process.env.META_WA_VERIFY_TOKEN;
  assert.equal((await post("Bearer echo-shared-secret")).statusCode, 200);
  assert.equal((await call("GET", "/api/auth/otp/config")).json().meta, true);
});

test("replies go through Echo when its send URL is set", async () => {
  process.env.ECHO_SEND_URL = "https://echo.test/send"; process.env.ECHO_API_KEY = "k";
  const { sendMetaText } = await import("../src/meta-signin.js");
  let seen;
  const ok = await sendMetaText("919800000000", "hi", { fetchImpl: async (url, init) => { seen = { url, init }; return { ok: true }; } });
  assert.equal(ok, true);
  assert.equal(seen.url, "https://echo.test/send");
  assert.equal(seen.init.headers.Authorization, "Bearer k");
  assert.deepEqual(JSON.parse(seen.init.body), { channel: "whatsapp", to: "919800000000", text: "hi", source: "paceup-signin" });
  delete process.env.ECHO_SEND_URL; delete process.env.ECHO_API_KEY;
});
