// deploy/drive-backup.cjs against a fake Google (sign-in + Drive) on localhost: upload, verify, weekly, prune, failure + restore test.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../deploy/drive-backup.cjs");

function fakeGoogle() {
  const files = new Map(); let n = 0; const state = { revoked: false, files };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x"); const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks); const send = (code, o) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (url.pathname === "/token") return state.revoked ? send(400, { error: "invalid_grant" }) : send(200, { access_token: "tok", expires_in: 3600 });
      if (url.pathname === "/upload/drive/v3/files") { const meta = JSON.parse(body); const id = `f${++n}`; files.set(id, { id, ...meta, data: null }); res.writeHead(200, { Location: `http://${req.headers.host}/put/${id}` }); return res.end(); }
      if (url.pathname.startsWith("/put/")) { const f = files.get(url.pathname.slice(5)); f.data = body; return send(200, { id: f.id, size: String(body.length) }); }
      if (url.pathname === "/drive/v3/files" && req.method === "POST") { const meta = JSON.parse(body); const id = `f${++n}`; files.set(id, { id, ...meta }); return send(200, { id }); }
      if (url.pathname === "/drive/v3/files" && req.method === "GET") {
        const qs = url.searchParams.get("q"); const parent = /'([^']+)' in parents/.exec(qs)?.[1]; const nm = /name='([^']+)'/.exec(qs)?.[1];
        let list = [...files.values()].filter((f) => !f.deleted);
        if (nm) list = list.filter((f) => f.name === nm && f.mimeType && (!parent || f.parents?.[0] === parent));
        else list = list.filter((f) => f.parents?.[0] === parent && !f.mimeType).sort((a, b) => (a.name < b.name ? 1 : -1));
        return send(200, { files: list.map((f) => ({ id: f.id, name: f.name, size: String(f.data?.length || 0) })) });
      }
      const m = /^\/drive\/v3\/files\/(\w+)$/.exec(url.pathname);
      if (m && req.method === "DELETE") { files.get(m[1]).deleted = true; res.writeHead(204); return res.end(); }
      if (m && url.searchParams.get("alt") === "media") { res.writeHead(200); return res.end(files.get(m[1]).data); }
      send(404, { error: "nope" });
    });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, state, base: `http://127.0.0.1:${server.address().port}` })));
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "drive-bk-"));
  const db = new Database(path.join(dir, "paceup.sqlite")); db.exec("CREATE TABLE users (id TEXT); INSERT INTO users VALUES ('a'),('b'),('c'); CREATE TABLE clubs (id TEXT); CREATE TABLE rides (id TEXT);"); db.close();
  fs.writeFileSync(path.join(dir, "drive-backup-auth.json"), JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: "r" }));
  return dir;
}
const run = (dir, base, ...args) => new Promise((resolve) => {
  import("node:child_process").then(({ spawn }) => {
    const p = spawn("node", [script, ...args], { env: { ...process.env, STATE_DIR: dir, DRIVE_API: `${base}/drive/v3`, DRIVE_UPLOAD: `${base}/upload/drive/v3`, GOOGLE_OAUTH: base, NODE_PATH: path.resolve(path.dirname(script), "../node_modules") } });
    let out = ""; p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (out += d)); p.on("close", (code) => resolve({ code, out }));
  });
});

test("uploads, verifies from Drive, skips when recent, restores", async () => {
  const g = await fakeGoogle(); const dir = setup();
  try {
    const r = await run(dir, g.base, "run");
    assert.equal(r.code, 0, r.out);
    const status = JSON.parse(fs.readFileSync(path.join(dir, "drive-backup-status.json")));
    assert.ok(status.last_ok_at && !status.last_error);
    const all = [...g.state.files.values()].filter((f) => f.data);
    assert.equal(all.length, 2, "one daily and one weekly");
    assert.match(all[0].name, /^paceup-\d{8}-\d{4}Z\.sqlite\.gz$/);
    assert.ok(zlib.gunzipSync(all[0].data).length > 1000);
    const again = await run(dir, g.base, "run");
    assert.match(again.out, /nothing to do/);
    assert.equal([...g.state.files.values()].filter((f) => f.data).length, 2);
    const rt = await run(dir, g.base, "restore-test", path.join(dir, "restored.sqlite"));
    assert.equal(rt.code, 0, rt.out); assert.match(rt.out, /integrity ok/); assert.match(rt.out, /"users":3/);
  } finally { g.server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("keeps the newest 30 daily and 8 weekly", async () => {
  const g = await fakeGoogle(); const dir = setup();
  try {
    await run(dir, g.base, "run");
    const st = JSON.parse(fs.readFileSync(path.join(dir, "drive-backup-status.json")));
    for (let i = 0; i < 35; i++) g.state.files.set(`old${i}`, { id: `old${i}`, name: `paceup-2026${String(i).padStart(4, "0")}-0000Z.sqlite.gz`, parents: [st.daily_id], data: Buffer.from("x") });
    for (let i = 0; i < 12; i++) g.state.files.set(`oldw${i}`, { id: `oldw${i}`, name: `paceup-2025${String(i).padStart(4, "0")}-0000Z.sqlite.gz`, parents: [st.weekly_id], data: Buffer.from("x") });
    const r = await run(dir, g.base, "run", "--force");
    assert.equal(r.code, 0, r.out);
    const live = (id) => [...g.state.files.values()].filter((f) => !f.deleted && f.parents?.[0] === id && f.data);
    assert.equal(live(st.daily_id).length, 30);
    assert.equal(live(st.weekly_id).length, 8);
    assert.ok(live(st.daily_id).some((f) => f.name > "paceup-20261"), "the new backup is the newest and is kept");
  } finally { g.server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a revoked sign-in is recorded and reported, not hidden", async () => {
  const g = await fakeGoogle(); const dir = setup(); g.state.revoked = true;
  try {
    const r = await run(dir, g.base, "run");
    assert.notEqual(r.code, 0);
    const st = JSON.parse(fs.readFileSync(path.join(dir, "drive-backup-status.json")));
    assert.match(st.last_error, /connect it again/); assert.equal(st.fail_count, 1); assert.equal(st.last_ok_at, undefined);
  } finally { g.server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
