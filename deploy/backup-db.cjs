// Writes a consistent copy of the live database next to the other backups and prints its path.
// Keeps the newest 5 automatic ones. Run from the repo so better-sqlite3 resolves.
// The old ones are removed BEFORE the new copy is written, so a nearly full disk can still take a backup.
const Database = require("better-sqlite3");
const fs = require("node:fs");
const path = require("node:path");
const KEEP = 5;
const dbPath = process.env.PACEUP_DB || "/var/lib/paceup/paceup.sqlite";
const dir = process.env.PACEUP_BACKUPS || path.join(path.dirname(dbPath), "backups");
fs.mkdirSync(dir, { recursive: true });
const autos = () => fs.readdirSync(dir).filter((f) => f.startsWith("paceup-pre-auto-")).sort();
const drop = (keep) => { for (const f of autos().slice(0, Math.max(0, autos().length - keep))) fs.unlinkSync(path.join(dir, f)); };
drop(KEEP - 1);
// Need room for one more copy (plus a margin). If short, give up the older copies until it fits.
const need = fs.statSync(dbPath).size * 1.2 + 20 * 1024 * 1024;
const free = () => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; };
for (let keep = KEEP - 2; keep >= 1 && free() < need; keep--) drop(keep);
if (free() < need) { console.error("not enough free disk space for a backup"); process.exit(1); }
const out = path.join(dir, `paceup-pre-auto-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}.sqlite`);
const db = new Database(dbPath, { readonly: true });
db.prepare("VACUUM INTO ?").run(out);
db.close();
if (!fs.existsSync(out) || fs.statSync(out).size === 0) { console.error("backup is empty"); process.exit(1); }
console.log(out);
