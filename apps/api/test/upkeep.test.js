// The daily Baileys update check and the hourly WhatsApp watch (scripts in .github/scripts).
import test from "node:test";
import assert from "node:assert/strict";
import { decide, lockedVersion } from "../../../.github/scripts/baileys-check.mjs";
import { problems } from "../../../.github/scripts/whatsapp-watch.mjs";

const now = Date.parse("2026-12-10T00:00:00Z");
const reg = (latest, times) => ({ "dist-tags": { latest }, time: times });

test("Baileys check: none, wait a day, update, major, never backwards", () => {
  const t = { "7.0.0-rc14": "2026-07-29T01:13:38Z", "7.0.0": "2026-12-01T00:00:00Z", "7.0.1": "2026-12-09T12:00:00Z", "8.0.0": "2026-12-01T00:00:00Z", "7.0.0-rc13": "2026-05-21T00:00:00Z" };
  assert.equal(decide({ current: "7.0.0-rc14", registry: reg("7.0.0-rc14", t), now }).action, "none");
  assert.equal(decide({ current: "7.0.0-rc14", registry: reg("7.0.0", t), now }).action, "update");
  assert.equal(decide({ current: "7.0.0", registry: reg("7.0.1", t), now }).action, "wait", "published 12h ago");
  assert.equal(decide({ current: "7.0.0", registry: reg("7.0.1", t), now: now + 86400000 }).action, "update");
  assert.equal(decide({ current: "7.0.0-rc14", registry: reg("8.0.0", t), now }).action, "major");
  assert.equal(decide({ current: "7.0.0-rc14", registry: reg("7.0.0-rc13", t), now }).action, "none", "a pulled release moves latest back");
});

test("Baileys check reads the version PaceUp runs from the lockfile", async () => {
  const { readFileSync } = await import("node:fs");
  const v = lockedVersion(readFileSync(new URL("../../../package-lock.json", import.meta.url), "utf8"));
  const pinned = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).dependencies.baileys;
  assert.equal(v, pinned, "package.json pins Baileys to the exact locked version, so nothing changes it but the daily job");
});

test("WhatsApp watch: quiet when all is well, plain-English lines when not", () => {
  assert.equal(problems({ worker_seen_s: 4, whatsapp: { linked: 2, connected: 2, down: [] } }), null);
  assert.match(problems(null)[0], /did not answer/);
  assert.match(problems({ worker_seen_s: 900, whatsapp: { down: [] } })[0], /not checked in for 15 minutes/);
  const p = problems({ worker_seen_s: 3, whatsapp: { down: [
    { club: "Folks On Forks", status: "reconnecting", code: "405", down_hours: 20 },
    { club: "New Gurgaon Cyclists", status: "reconnecting", code: "405", down_hours: 216 },
    { club: "Gone Club", status: "unlinked", code: null, down_hours: null }] } });
  assert.equal(p[0], "Folks On Forks: not connected for 20 hours. WhatsApp's reason: 405 (WhatsApp refused PaceUp's WhatsApp version).");
  assert.match(p[1], /for 9 days/);
  assert.match(p[2], /link the number again/);
});

test("Backup watch: quiet when Drive is current or the server predates it, loud when not connected or stale", () => {
  const w = { worker_seen_s: 3, whatsapp: { down: [] } };
  assert.equal(problems({ ...w, drive_backup: { connected: true, age_hours: 5, error: null } }), null);
  assert.match(problems({ ...w, drive_backup: { connected: false, age_hours: null } })[0], /not connected/);
  assert.match(problems({ ...w, drive_backup: { connected: true, age_hours: 30, error: "Drive PUT 500" } })[0], /for 30 hours.*Drive PUT 500/);
  assert.match(problems({ ...w, drive_backup: { connected: true, age_hours: null } })[0], /yet/);
});
