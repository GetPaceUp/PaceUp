#!/usr/bin/env node
// Off-server backups to Google Drive, with no PC and no person involved.
//
//   node deploy/drive-backup.cjs run [--force]   take a snapshot, upload it, verify it from Drive, prune. Does nothing if a backup
//                                                 already reached Drive in the last 20 hours (auto-deploy.sh calls this every ~30 min,
//                                                 so a missed or failed night is retried by itself).
//   node deploy/drive-backup.cjs auth            one-time Google sign-in (device flow: prints a short code, the owner types it at
//                                                 google.com/device on any phone). Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET once.
//   node deploy/drive-backup.cjs status          prints the status file
//   node deploy/drive-backup.cjs restore-test [out.sqlite]   downloads the newest daily from Drive and checks it opens and passes integrity_check
//
// Drive layout (scope drive.file: PaceUp only ever sees what it created itself):
//   PaceUp Backups/daily/paceup-YYYYMMDD-HHMMZ.sqlite.gz   newest 30 kept
//   PaceUp Backups/weekly/...                              the first backup of each week (weeks start Sunday, IST), newest 8 kept
// The WhatsApp login folders are never included: only the database snapshot (VACUUM INTO, integrity-checked).
// Files: $STATE_DIR/drive-backup-auth.json (client + refresh token, mode 600), $STATE_DIR/drive-backup-status.json (read by /health).
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");

const STATE_DIR = process.env.STATE_DIR || "/var/lib/paceup";
const DB_PATH = process.env.PACEUP_DB || path.join(STATE_DIR, "paceup.sqlite");
const AUTH_FILE = process.env.DRIVE_AUTH_FILE || path.join(STATE_DIR, "drive-backup-auth.json");
const STATUS_FILE = process.env.DRIVE_STATUS_FILE || path.join(STATE_DIR, "drive-backup-status.json");
const DRIVE_API = process.env.DRIVE_API || "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = process.env.DRIVE_UPLOAD || "https://www.googleapis.com/upload/drive/v3";
const OAUTH = process.env.GOOGLE_OAUTH || "https://oauth2.googleapis.com";
const KEEP_DAILY = 30, KEEP_WEEKLY = 8, DUE_HOURS = 20;
const ROOT_NAME = "PaceUp Backups";

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const writeJson = (f, o) => { const tmp = `${f}.tmp`; fs.writeFileSync(tmp, JSON.stringify(o, null, 2), { mode: 0o600 }); fs.renameSync(tmp, f); };
const log = (...a) => console.log("[drive-backup]", ...a);
const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace(/^(\d{8})T(\d{4})\d{2}Z$/, "$1-$2Z");

async function form(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body), signal: AbortSignal.timeout(30000) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

// ---- one-time sign-in -------------------------------------------------------------------------------------------------------
async function auth() {
  const client_id = process.env.GOOGLE_CLIENT_ID, client_secret = process.env.GOOGLE_CLIENT_SECRET;
  if (!client_id || !client_secret) throw new Error("set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (a 'TVs and Limited Input devices' OAuth client)");
  const start = await form(`${OAUTH}/device/code`, { client_id, scope: "https://www.googleapis.com/auth/drive.file" });
  if (!start.json.device_code) throw new Error(`Google refused the sign-in request: ${JSON.stringify(start.json)}`);
  console.log(`\nOpen ${start.json.verification_url} on any phone and enter this code: ${start.json.user_code}\n`);
  const until = Date.now() + (start.json.expires_in || 1800) * 1000;
  let wait = (start.json.interval || 5) * 1000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, wait));
    const t = await form(`${OAUTH}/token`, { client_id, client_secret, device_code: start.json.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
    if (t.json.refresh_token) { writeJson(AUTH_FILE, { client_id, client_secret, refresh_token: t.json.refresh_token, connected_at: new Date().toISOString() }); log("connected. Run: node deploy/drive-backup.cjs run --force"); return; }
    if (t.json.error === "slow_down") wait += 5000;
    else if (t.json.error && t.json.error !== "authorization_pending") throw new Error(`sign-in failed: ${t.json.error}`);
  }
  throw new Error("the code expired before it was entered; run auth again");
}

// ---- Drive helpers ----------------------------------------------------------------------------------------------------------
let cachedToken = null;
async function accessToken() {
  if (cachedToken && cachedToken.exp > Date.now() + 60000) return cachedToken.value;
  const a = readJson(AUTH_FILE);
  if (!a?.refresh_token) throw new Error("Google Drive is not connected yet (no sign-in on this server)");
  const t = await form(`${OAUTH}/token`, { client_id: a.client_id, client_secret: a.client_secret, refresh_token: a.refresh_token, grant_type: "refresh_token" });
  if (!t.json.access_token) throw new Error(t.json.error === "invalid_grant" ? "Google Drive sign-in was revoked or expired: connect it again" : `Google would not give access: ${t.json.error || t.status}`);
  cachedToken = { value: t.json.access_token, exp: Date.now() + (t.json.expires_in || 3000) * 1000 };
  return cachedToken.value;
}
async function drive(method, url, { json, body, headers = {}, raw } = {}) {
  const r = await fetch(url, { method, headers: { Authorization: `Bearer ${await accessToken()}`, ...(json ? { "Content-Type": "application/json" } : {}), ...headers }, body: json ? JSON.stringify(json) : body, signal: AbortSignal.timeout(120000) });
  if (raw) { if (!r.ok) throw new Error(`Drive ${method} ${r.status}`); return r; }
  const text = await r.text();
  if (!r.ok) throw new Error(`Drive ${method} ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}
const q = (s) => s.replace(/'/g, "\\'");
async function folder(name, parent) {
  const parentQ = parent ? ` and '${parent}' in parents` : "";
  const found = await drive("GET", `${DRIVE_API}/files?q=${encodeURIComponent(`name='${q(name)}' and mimeType='application/vnd.google-apps.folder' and trashed=false${parentQ}`)}&fields=files(id)&pageSize=1`);
  if (found.files?.[0]) return found.files[0].id;
  return (await drive("POST", `${DRIVE_API}/files?fields=id`, { json: { name, mimeType: "application/vnd.google-apps.folder", ...(parent ? { parents: [parent] } : {}) } })).id;
}
async function listFiles(parent) {
  const out = []; let pageToken = "";
  do {
    const r = await drive("GET", `${DRIVE_API}/files?q=${encodeURIComponent(`'${parent}' in parents and trashed=false and mimeType!='application/vnd.google-apps.folder'`)}&orderBy=name%20desc&fields=nextPageToken,files(id,name,size)&pageSize=200${pageToken ? `&pageToken=${pageToken}` : ""}`);
    out.push(...(r.files || [])); pageToken = r.nextPageToken || "";
  } while (pageToken);
  return out;
}
async function upload(parent, name, buf) {
  const init = await drive("POST", `${DRIVE_UPLOAD}/files?uploadType=resumable&fields=id,size`, { json: { name, parents: [parent] }, headers: { "X-Upload-Content-Type": "application/gzip" }, raw: true });
  const loc = init.headers.get("location");
  const r = await fetch(loc, { method: "PUT", headers: { "Content-Type": "application/gzip", "Content-Length": String(buf.length) }, body: buf, signal: AbortSignal.timeout(300000) });
  if (!r.ok) throw new Error(`Drive upload ${r.status}`);
  return r.json();
}
async function prune(parent, keep) {
  const files = await listFiles(parent);
  for (const f of files.slice(keep)) await drive("DELETE", `${DRIVE_API}/files/${f.id}`, { raw: true });
  return Math.min(files.length, keep);
}
async function download(id) { return Buffer.from(await (await drive("GET", `${DRIVE_API}/files/${id}?alt=media`, { raw: true })).arrayBuffer()); }

// ---- backup -----------------------------------------------------------------------------------------------------------------
function snapshot() {
  const Database = require("better-sqlite3");
  const tmp = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "paceup-drive-")), "snap.sqlite");
  const db = new Database(DB_PATH, { readonly: true });
  try { db.prepare("VACUUM INTO ?").run(tmp); } finally { db.close(); }
  const check = new Database(tmp, { readonly: true });
  const ok = check.pragma("integrity_check", { simple: true });
  const users = check.prepare("SELECT COUNT(*) n FROM users").get().n;
  check.close();
  if (ok !== "ok") throw new Error(`snapshot failed integrity_check: ${ok}`);
  return { tmp, users };
}
const istWeek = (d) => { const x = new Date(d.getTime() + 330 * 60000); x.setUTCDate(x.getUTCDate() - x.getUTCDay()); return x.toISOString().slice(0, 10); }; // the Sunday that starts the week

async function run({ force = false } = {}) {
  const status = readJson(STATUS_FILE) || {};
  if (!force && status.last_ok_at && Date.now() - new Date(status.last_ok_at).getTime() < DUE_HOURS * 3600e3) return log("a backup reached Drive recently; nothing to do");
  const now = new Date();
  status.last_try_at = now.toISOString();
  let snap;
  try {
    snap = snapshot();
    const gz = zlib.gzipSync(fs.readFileSync(snap.tmp), { level: 9 });
    const name = `paceup-${stamp(now)}.sqlite.gz`;
    if (!status.root_id || !status.daily_id || !status.weekly_id) {
      status.root_id = await folder(ROOT_NAME);
      status.daily_id = await folder("daily", status.root_id);
      status.weekly_id = await folder("weekly", status.root_id);
    }
    let up;
    try { up = await upload(status.daily_id, name, gz); }
    catch (e) { if (!/404/.test(String(e))) throw e; status.root_id = status.daily_id = status.weekly_id = null; throw new Error("the Drive folder was removed; it will be recreated on the next try"); }
    // Prove the copy in Drive is the one we sent: download, unzip, open it, count users.
    const back = zlib.gunzipSync(await download(up.id));
    const vf = snap.tmp + ".verify"; fs.writeFileSync(vf, back);
    const Database = require("better-sqlite3"); const v = new Database(vf, { readonly: true });
    const vok = v.pragma("integrity_check", { simple: true }); const vusers = v.prepare("SELECT COUNT(*) n FROM users").get().n; v.close();
    if (vok !== "ok" || vusers !== snap.users) throw new Error(`the copy in Drive did not verify (${vok}, ${vusers} vs ${snap.users} users)`);
    if (status.last_weekly_week !== istWeek(now)) { await upload(status.weekly_id, name, gz); status.last_weekly_week = istWeek(now); }
    status.daily_count = await prune(status.daily_id, KEEP_DAILY);
    status.weekly_count = await prune(status.weekly_id, KEEP_WEEKLY);
    Object.assign(status, { last_ok_at: new Date().toISOString(), last_file: name, last_bytes: gz.length, last_error: null, fail_count: 0 });
    log(`ok: ${name} (${gz.length} bytes, ${snap.users} users verified in Drive); daily ${status.daily_count}, weekly ${status.weekly_count}`);
  } catch (e) {
    status.last_error = String(e.message || e); status.fail_count = (status.fail_count || 0) + 1;
    console.error("[drive-backup] FAILED:", status.last_error);
    process.exitCode = 1;
  } finally {
    if (snap) fs.rmSync(path.dirname(snap.tmp), { recursive: true, force: true });
    writeJson(STATUS_FILE, status);
  }
  await alertIfNeeded(status);
}

// WhatsApp the PaceUp Admin when the backup keeps failing (once a day at most). GitHub's hourly watch is the second, independent alarm.
async function alertIfNeeded(status) {
  const stale = !status.last_ok_at || Date.now() - new Date(status.last_ok_at).getTime() > 26 * 3600e3;
  if (!stale || !status.last_error) return;
  const f = path.join(STATE_DIR, "drive-backup-alerted");
  try { if (Date.now() - fs.statSync(f).mtimeMs < 24 * 3600e3) return; } catch { /* never alerted */ }
  fs.writeFileSync(f, new Date().toISOString());
  const msg = `⚠️ PaceUp: no backup has reached Google Drive for over 26 hours. Reason: ${status.last_error}`;
  try { require("node:child_process").execFileSync("node", [path.join(__dirname, "notify.cjs"), msg], { stdio: "inherit" }); } catch { /* notify.cjs already printed why */ }
}

async function restoreTest(out) {
  const status = readJson(STATUS_FILE);
  if (!status?.daily_id) throw new Error("no backup folder recorded yet");
  const files = await listFiles(status.daily_id);
  if (!files[0]) throw new Error("no backups in Drive");
  const buf = zlib.gunzipSync(await download(files[0].id));
  const f = out || path.join(os.tmpdir(), `restore-test-${Date.now()}.sqlite`);
  fs.writeFileSync(f, buf);
  const Database = require("better-sqlite3"); const d = new Database(f, { readonly: true });
  const tables = d.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table'").get().n;
  const counts = Object.fromEntries(["users", "clubs", "rides"].map((t) => { try { return [t, d.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n]; } catch { return [t, null]; } }));
  const ok = d.pragma("integrity_check", { simple: true }); d.close();
  log(`restore test of ${files[0].name}: integrity ${ok}, ${tables} tables, counts ${JSON.stringify(counts)} -> ${f}`);
  if (ok !== "ok") process.exitCode = 1;
}

(async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === "auth") await auth();
    else if (cmd === "run") await run({ force: rest.includes("--force") });
    else if (cmd === "status") console.log(JSON.stringify(readJson(STATUS_FILE) || {}, null, 2));
    else if (cmd === "restore-test") await restoreTest(rest[0]);
    else { console.error("usage: drive-backup.cjs run [--force] | auth | status | restore-test [out]"); process.exitCode = 2; }
  } catch (e) { console.error("[drive-backup]", e.message); process.exitCode = 1; }
})();
