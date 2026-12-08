// PaceUp media Worker (Cloudflare). Phones upload and download activity photos and videos here,
// straight to/from the R2 bucket bound as MEDIA, so the files never pass through the PaceUp server
// and downloads cost nothing. Every request carries a ticket the PaceUp server signed with its
// Ed25519 key (apps/api/src/media.js); this Worker only checks it. No secrets are stored here: the
// public key is read from PaceUp's /api/media/key (or the MEDIA_PUBKEY variable, if set).
//
// Routes (all take ?t=<ticket>):
//   GET|HEAD /o/<key>            read (Range supported, for video). &dl=1 downloads as the original filename.
//   PUT      /o/<key>            upload in one go (files up to 95 MB; Workers cap a request body at 100 MB)
//   DELETE   /o/<key>            remove
//   POST     /m/<key>?a=create   start a multipart upload  -> { uploadId }
//   PUT      /m/<key>?u=&n=      one part (<= 95 MB)        -> { partNumber, etag }
//   POST     /m/<key>?a=done&u=  finish, body { parts }     (total checked against the ticket's size)
//   DELETE   /m/<key>?u=         abandon

const ORIGINS = ["https://getpaceup.com", "http://localhost:5173", "http://127.0.0.1:5173"];
const PART_MAX = 95 * 1024 * 1024;

let keyCache = null; // { key: CryptoKey, at: ms }
async function publicKey(env) {
  if (keyCache && Date.now() - keyCache.at < 10 * 60 * 1000) return keyCache.key;
  let raw = env.MEDIA_PUBKEY;
  if (!raw) {
    const res = await fetch(`${env.PACEUP_ORIGIN || "https://getpaceup.com"}/api/media/key`, { cf: { cacheTtl: 300 } });
    if (!res.ok) throw new Error(`key ${res.status}`);
    raw = (await res.json()).key;
  }
  const key = await crypto.subtle.importKey("raw", b64u(raw), { name: "Ed25519" }, false, ["verify"]);
  keyCache = { key, at: Date.now() };
  return key;
}
function b64u(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function ticketFor(env, t, op, key) {
  if (!t || !t.includes(".")) return null;
  const [payload, sig] = t.split(".");
  let ok = false;
  try { ok = await crypto.subtle.verify({ name: "Ed25519" }, await publicKey(env), b64u(sig), new TextEncoder().encode(payload)); } catch { ok = false; }
  if (!ok) return null;
  const body = JSON.parse(new TextDecoder().decode(b64u(payload)));
  if (!(body.e * 1000 > Date.now()) || !body.o.includes(op) || !body.k.includes(key)) return null;
  return body;
}

function cors(request, headers = new Headers()) {
  const origin = request.headers.get("origin");
  headers.set("vary", "origin"); // always: an <img> load (no Origin) must not be cached as the answer to a fetch (with Origin)
  if (origin && ORIGINS.includes(origin)) {
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-allow-methods", "GET, HEAD, PUT, POST, DELETE");
    headers.set("access-control-allow-headers", "content-type, range");
    headers.set("access-control-expose-headers", "content-length, content-range, etag");
    headers.set("access-control-max-age", "86400");
  }
  return headers;
}
const reply = (request, body, status = 200, extra = {}) => {
  const headers = cors(request, new Headers(extra));
  if (body && typeof body === "object" && !(body instanceof ReadableStream)) { headers.set("content-type", "application/json"); body = JSON.stringify(body); }
  return new Response(body, { status, headers });
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(request) });
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/(o|m)\/(media\/[0-9a-f-]{36}\/[0-9a-f-]{36}(?:\.[tv]\.jpg)?)$/);
    if (!m) return reply(request, "Not found", 404);
    const [, route, key] = m;
    const t = url.searchParams.get("t");
    const method = request.method;

    if (route === "o" && (method === "GET" || method === "HEAD")) {
      const ticket = (method === "HEAD" && await ticketFor(env, t, "head", key)) || await ticketFor(env, t, "get", key);
      if (!ticket) return reply(request, "Link expired. Reload the page.", 403);
      if (method === "HEAD") {
        const head = await env.MEDIA.head(key);
        if (!head) return reply(request, null, 404);
        return reply(request, null, 200, { "content-length": String(head.size), etag: head.httpEtag });
      }
      const obj = await env.MEDIA.get(key, { range: request.headers, onlyIf: request.headers });
      if (!obj) return reply(request, "Gone. Photos are kept for 1 day.", 404);
      const headers = new Headers();
      obj.writeHttpMetadata(headers);
      headers.set("etag", obj.httpEtag);
      headers.set("accept-ranges", "bytes");
      headers.set("cache-control", /\.[tv]\.jpg$/.test(key) ? "private, max-age=86400" : "private, max-age=3600");
      if (url.searchParams.get("dl") === "1" && ticket?.f) {
        const name = String(ticket.f).replace(/["\\\r\n]/g, "");
        headers.set("content-disposition", `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`);
      }
      if (!("body" in obj)) return reply(request, null, 304, Object.fromEntries(headers));
      let status = 200;
      if (obj.range && request.headers.has("range")) {
        const { offset = 0, length = obj.size - offset } = obj.range;
        headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
        headers.set("content-length", String(length));
        status = 206;
      } else headers.set("content-length", String(obj.size));
      return new Response(obj.body, { status, headers: cors(request, headers) });
    }

    if (route === "o" && method === "DELETE") {
      if (!(await ticketFor(env, t, "del", key))) return reply(request, "Not allowed", 403);
      await env.MEDIA.delete(key);
      return reply(request, { ok: true });
    }

    if (route === "o" && method === "PUT") {
      const ticket = await ticketFor(env, t, "put", key);
      if (!ticket) return reply(request, "Link expired. Try again.", 403);
      const size = Number(request.headers.get("content-length"));
      const max = /\.[tv]\.jpg$/.test(key) ? 4 * 1024 * 1024 : Math.min(ticket.m || 0, PART_MAX);
      if (!size || size > max) return reply(request, "Too big", 413);
      const type = request.headers.get("content-type") || "application/octet-stream";
      await env.MEDIA.put(key, request.body, { httpMetadata: { contentType: type } });
      return reply(request, { ok: true });
    }

    if (route === "m") {
      const ticket = await ticketFor(env, t, "mpu", key);
      if (!ticket || /\.[tv]\.jpg$/.test(key)) return reply(request, "Link expired. Try again.", 403);
      const action = url.searchParams.get("a");
      const uploadId = url.searchParams.get("u");
      if (method === "POST" && action === "create") {
        const up = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: request.headers.get("content-type") || "application/octet-stream" } });
        return reply(request, { uploadId: up.uploadId });
      }
      if (!uploadId) return reply(request, "Missing upload", 400);
      const up = env.MEDIA.resumeMultipartUpload(key, uploadId);
      if (method === "PUT") {
        const n = Number(url.searchParams.get("n"));
        const size = Number(request.headers.get("content-length"));
        const maxParts = Math.ceil((ticket.m || 0) / (5 * 1024 * 1024)) + 1;
        if (!(n >= 1 && n <= Math.min(maxParts, 10000)) || !size || size > PART_MAX || size > (ticket.m || 0)) return reply(request, "Bad part", 400);
        const part = await up.uploadPart(n, request.body);
        return reply(request, part);
      }
      if (method === "POST" && action === "done") {
        const { parts } = await request.json();
        const obj = await up.complete(parts);
        if (obj.size > (ticket.m || 0)) { await env.MEDIA.delete(key); return reply(request, "Too big", 413); }
        return reply(request, { ok: true, size: obj.size });
      }
      if (method === "DELETE") { await up.abort(); return reply(request, { ok: true }); }
    }
    return reply(request, "Not allowed", 405);
  }
};
