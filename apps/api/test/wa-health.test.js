import test from "node:test";
import assert from "node:assert/strict";
import { useTempDatabase, makeClient } from "./helpers.js";

useTempDatabase();
const { buildApp } = await import("../src/server.js");
const { db } = await import("../src/db.js");
const { whatsappHealth } = await import("../src/whatsapp/health.js");
const app = await buildApp({ logger: false, authRateLimit: 1000 });
const { call, registerOwner } = makeClient(app);

const now = Date.now();
const ago = (min) => new Date(now - min * 60000).toISOString();
const conn = (clubId, fields) => {
  db.prepare("INSERT OR IGNORE INTO whatsapp_connections (club_id, updated_at) VALUES (?, ?)").run(clubId, ago(0));
  const keys = Object.keys(fields);
  db.prepare(`UPDATE whatsapp_connections SET ${keys.map((k) => `${k} = @${k}`).join(", ")} WHERE club_id = @clubId`).run({ ...fields, clubId });
};

test("/health lists club numbers that are down, with WhatsApp's code, and ignores short reconnects", async () => {
  const up = await registerOwner("Up Owner", "up@example.com", "Up Club");
  const blip = await registerOwner("Blip Owner", "blip@example.com", "Blip Club");
  const dead = await registerOwner("Dead Owner", "dead@example.com", "Dead Club");
  const off = await registerOwner("Off Owner", "off@example.com", "Off Club");
  const gone = await registerOwner("Gone Owner", "gone@example.com", "Gone Club");
  const linking = await registerOwner("New Owner", "new@example.com", "New Club");
  conn(up.clubId, { desired: "on", status: "connected", last_seen_at: ago(0) });
  conn(blip.clubId, { desired: "on", status: "reconnecting", last_seen_at: ago(3), last_error: "Connection Closed (428)" });
  conn(dead.clubId, { desired: "on", status: "reconnecting", last_seen_at: ago(60 * 30), last_error: "Connection Failure (405)" });
  conn(off.clubId, { desired: "off", status: "disconnected" });
  conn(gone.clubId, { desired: "off", status: "logged_out", updated_at: ago(60) });
  conn(linking.clubId, { desired: "on", status: "pairing" });

  const h = whatsappHealth(db, now);
  assert.equal(h.linked, 3);
  assert.equal(h.connected, 1);
  assert.deepEqual(h.down, [
    { club: "Dead Club", status: "reconnecting", code: "405", down_hours: 30 },
    { club: "Gone Club", status: "unlinked", code: null, down_hours: null }
  ]);
  const body = (await call("GET", "/health")).json();
  assert.equal(body.status, "ok");
  assert.equal(body.whatsapp.down.length, 2);
});
