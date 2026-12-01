// Daily Baileys check (run by .github/workflows/baileys-update.yml). Compares the Baileys version PaceUp runs
// (package-lock.json) with npm's "latest" release and prints one decision for the workflow:
//   action=none     already on the latest release
//   action=wait     a newer release is under a day old: let it settle (a broken release is usually pulled within hours)
//   action=update   newer, same major version: the workflow tests it and ships it if every check passes
//   action=major    newer major version (e.g. 8.x): may need code changes, so it opens an issue for approval
// Usage: node .github/scripts/baileys-check.mjs [lockfile]   (prints key=value lines for $GITHUB_OUTPUT)
import { readFileSync } from "node:fs";

export const SETTLE_MS = 24 * 3600 * 1000;
const major = (v) => Number(String(v).split(".")[0]);

/** Pure decision, so it can be tested without the network. */
export function decide({ current, registry, now = Date.now() }) {
  const latest = registry["dist-tags"]?.latest;
  if (!latest || latest === current) return { action: "none", current, latest: latest || current };
  const latestAt = Date.parse(registry.time?.[latest] || "");
  const currentAt = Date.parse(registry.time?.[current] || "");
  // "latest" can point back to an older release if the maintainers pull a bad one: never go backwards.
  if (Number.isFinite(currentAt) && Number.isFinite(latestAt) && latestAt <= currentAt) return { action: "none", current, latest };
  if (Number.isFinite(latestAt) && now - latestAt < SETTLE_MS) return { action: "wait", current, latest };
  if (major(latest) !== major(current)) return { action: "major", current, latest };
  return { action: "update", current, latest };
}

export function lockedVersion(lockText) {
  return JSON.parse(lockText).packages?.["node_modules/baileys"]?.version;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const current = lockedVersion(readFileSync(process.argv[2] || "package-lock.json", "utf8"));
  const res = await fetch("https://registry.npmjs.org/baileys", { headers: { accept: "application/json" } });
  if (!res.ok) { console.error(`npm registry answered ${res.status}`); process.exit(1); }
  const d = decide({ current, registry: await res.json() });
  for (const [k, v] of Object.entries(d)) console.log(`${k}=${v}`);
}
