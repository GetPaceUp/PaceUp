// Sign-in codes through PaceUp's official WhatsApp number (Meta Cloud API).
//
// The person taps "Get code on WhatsApp"; WhatsApp opens with "LOGIN <token>" ready to send to PaceUp's number.
// When Meta's webhook delivers that message, the number it came from is the proven phone, and the code goes
// back as a plain reply inside the 24-hour window (no template needed). The browser never learns the phone
// or the code: it types the code it sees in WhatsApp, so a link someone else sends you can't sign them in as you.
//
// Echo (the F&P communication hub) owns Meta's webhook for this number and forwards LOGIN messages here:
// the same JSON body, with "Authorization: Bearer <META_FORWARD_SECRET>" (or Meta's own signature header untouched).
// Off unless META_WA_PHONE_ID, META_WA_TOKEN, META_WA_NUMBER and (META_FORWARD_SECRET or META_WA_APP_SECRET) are set.
// If Meta fails to send, the code goes out through the PaceUp Admin's linked number instead (otp.js).
import { randomBytes, createHash, createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { db, DomainError } from "./db.js";
import { startCode, paceupSenderClub } from "./otp.js";

const TOKEN_TTL_MS = 10 * 60 * 1000;
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const hashToken = (t) => createHash("sha256").update(`wa-login:${String(t).toUpperCase()}`).digest("hex");
const env = (k) => process.env[k] || "";

// Replies go out through Echo when ECHO_SEND_URL is set, else straight to Meta's Graph API.
const canSend = () => Boolean(env("ECHO_SEND_URL") && env("ECHO_API_KEY")) || Boolean(env("META_WA_PHONE_ID") && env("META_WA_TOKEN"));
export const metaEnabled = () => Boolean(canSend() && env("META_WA_NUMBER") && (env("META_FORWARD_SECRET") || env("META_WA_APP_SECRET")));

function newToken() {
  const bytes = randomBytes(8);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
}

export function createLoginToken(ip = null) {
  const token = newToken();
  const now = Date.now();
  db.prepare("DELETE FROM wa_login_tokens WHERE expires_at < ?").run(iso(now - 60 * 60 * 1000));
  db.prepare("INSERT INTO wa_login_tokens (token_hash, created_at, expires_at, ip) VALUES (?, ?, ?, ?)").run(hashToken(token), iso(now), iso(now + TOKEN_TTL_MS), ip);
  const number = env("META_WA_NUMBER").replace(/\D/g, "");
  return { token, url: `https://wa.me/${number}?text=${encodeURIComponent(`LOGIN ${token}`)}`, expires_in: TOKEN_TTL_MS / 1000 };
}

/** The phone a token was claimed by, for sign-in. Throws the same friendly error whatever is wrong with it. */
export function phoneForLoginToken(token) {
  const row = db.prepare("SELECT phone, expires_at FROM wa_login_tokens WHERE token_hash = ?").get(hashToken(token));
  // The code itself lives 5 minutes; the token only needs to outlast it a little.
  if (!row?.phone || new Date(row.expires_at).getTime() + 10 * 60 * 1000 < Date.now()) throw new DomainError(400, "That code has expired. Ask for a new one.");
  return row.phone;
}

export function loginTokenStatus(token) {
  const row = db.prepare("SELECT phone, expires_at FROM wa_login_tokens WHERE token_hash = ?").get(hashToken(token));
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return { state: "expired" };
  return row.phone ? { state: "sent", phone_tail: row.phone.slice(-5) } : { state: "waiting" };
}

/** Sends a free-form WhatsApp text from PaceUp's number. Resolves true when Echo or Meta accepted it. */
export async function sendMetaText(to, body, { fetchImpl = fetch } = {}) {
  try {
    if (env("ECHO_SEND_URL") && env("ECHO_API_KEY")) {
      const res = await fetchImpl(env("ECHO_SEND_URL"), {
        method: "POST",
        headers: { Authorization: `Bearer ${env("ECHO_API_KEY")}`, "Content-Type": "application/json" },
        body: JSON.stringify({ channel: "whatsapp", to, text: body, source: "paceup-signin" }),
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) { console.error(`Echo send failed ${res.status}: ${(await res.text()).slice(0, 300)}`); return false; }
      return true;
    }
    const res = await fetchImpl(`https://graph.facebook.com/${env("META_WA_API_VERSION") || "v23.0"}/${env("META_WA_PHONE_ID")}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env("META_WA_TOKEN")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, type: "text", text: { body, preview_url: false } }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) { console.error(`Meta WhatsApp send failed ${res.status}: ${(await res.text()).slice(0, 300)}`); return false; }
    return true;
  } catch (error) { console.error(`Meta WhatsApp send failed: ${error.message}`); return false; }
}

/** Last resort when Meta won't send: the same reply through the PaceUp Admin's linked number. */
function queueFallback(phone, text) {
  const club = paceupSenderClub();
  if (!club) return false;
  const now = Date.now();
  db.prepare("INSERT INTO whatsapp_direct (id, club_id, to_phone, text, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(randomUUID(), club, phone, text, iso(now + 5 * 60 * 1000), iso(now));
  return true;
}

const reply = async (to, text, send) => { if (!(await send(to, text))) queueFallback(to, text); };

/** One incoming WhatsApp message. Only "LOGIN <token>" does anything. */
export async function handleIncoming(from, text, { send = sendMetaText } = {}) {
  const match = /\bLOGIN\s+([A-Z0-9]{8})\b/i.exec(String(text || ""));
  if (!match || !/^\d{8,15}$/.test(from)) return;
  const th = hashToken(match[1]);
  const claimed = db.transaction(() => {
    const row = db.prepare("SELECT phone, expires_at FROM wa_login_tokens WHERE token_hash = ?").get(th);
    if (!row || row.phone || new Date(row.expires_at).getTime() < Date.now()) return false;
    db.prepare("UPDATE wa_login_tokens SET phone = ?, claimed_at = ? WHERE token_hash = ? AND phone IS NULL").run(from, iso(), th);
    return true;
  }).immediate();
  if (!claimed) return reply(from, "That link has expired. Go back to PaceUp and tap *Get code on WhatsApp* again.", send);
  let issued;
  try { issued = startCode(from, { purpose: "login", meta: true }); }
  catch (error) {
    if (!(error instanceof DomainError)) throw error;
    // Too soon or too many: say so, and let them ask again from the sign-in screen.
    db.prepare("UPDATE wa_login_tokens SET phone = NULL, claimed_at = NULL WHERE token_hash = ?").run(th);
    return reply(from, "Please wait a minute, then tap *Get code on WhatsApp* on PaceUp again.", send);
  }
  await reply(from, `*${issued.code}* is your PaceUp code. It expires in 5 minutes. Never share it with anyone.`, send);
}

/** Echo's shared secret, compared in constant time. */
export function validForwardSecret(header) {
  const secret = env("META_FORWARD_SECRET");
  if (!secret || typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const a = createHash("sha256").update(header.slice(7)).digest(), b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

/** Meta signs every webhook with the app secret: HMAC-SHA256 of the raw body, as "sha256=<hex>". */
export function validSignature(rawBody, header) {
  const secret = env("META_WA_APP_SECRET");
  if (!secret || typeof header !== "string" || !header.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const given = Buffer.from(header.slice(7), "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function registerMetaSigninRoutes(app, { limit }) {
  app.get("/api/auth/otp/config", async () => (metaEnabled() ? { meta: true } : { meta: false }));

  app.post("/api/auth/otp/wa-start", { config: limit(10) }, async (req, reply) => {
    if (!metaEnabled()) return reply.code(404).send({ error: "Not available." });
    return createLoginToken(req.ip);
  });

  app.get("/api/auth/otp/wa-status", {
    config: { rateLimit: { max: 400, timeWindow: "15 minutes" } },
    schema: { querystring: { type: "object", properties: { token: { type: "string", maxLength: 20 } }, required: ["token"] } }
  }, async (req, reply) => {
    if (!metaEnabled()) return reply.code(404).send({ error: "Not available." });
    return loginTokenStatus(req.query.token);
  });

  // Meta's webhook. Its own scope so the raw body is kept for the signature check.
  app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
      req.rawBody = body;
      try { done(null, JSON.parse(body.toString("utf8"))); } catch (error) { error.statusCode = 400; done(error); }
    });
    scope.get("/api/meta/webhook", async (req, reply) => {
      const q = req.query || {};
      if (metaEnabled() && env("META_WA_VERIFY_TOKEN") && q["hub.mode"] === "subscribe" && q["hub.verify_token"] === env("META_WA_VERIFY_TOKEN")) return reply.type("text/plain").send(String(q["hub.challenge"] ?? ""));
      return reply.code(403).send({ error: "Forbidden." });
    });
    scope.post("/api/meta/webhook", async (req, reply) => {
      if (!metaEnabled() || !(validForwardSecret(req.headers.authorization) || validSignature(req.rawBody, req.headers["x-hub-signature-256"]))) return reply.code(403).send({ error: "Forbidden." });
      for (const entry of req.body?.entry ?? []) for (const change of entry.changes ?? []) {
        for (const m of change.value?.messages ?? []) {
          if (m.type !== "text") continue;
          // Never let one bad message make Meta retry the whole batch.
          try { await handleIncoming(String(m.from), m.text?.body); } catch (error) { req.log.error(error); }
        }
      }
      return { ok: true };
    });
  });
}
