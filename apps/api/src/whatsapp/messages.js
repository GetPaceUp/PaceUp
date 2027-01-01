// Message text for the club group. WhatsApp formatting: *bold*.
const appUrl = () => (process.env.APP_BASE_URL || "http://localhost:5173").replace(/\/$/, "");
export const rideLink = (ride) => `${appUrl()}/r/${ride.share_code}`;

const TZ = () => process.env.PACEUP_TIMEZONE || "Asia/Kolkata";
export function whenText(iso, { short = false } = {}) {
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-GB", { timeZone: TZ(), weekday: "short", ...(short ? {} : { day: "numeric", month: "short" }) });
  const time = d.toLocaleTimeString("en-US", { timeZone: TZ(), hour: "numeric", minute: "2-digit" });
  return short ? `${day} ${time}` : `${day} · ${time}`;
}

// Titles people save before a name ("Dr Ankit Bhartia" is "Ankit B.", not "Dr B.").
const TITLE = /^(dr|mr|mrs|ms|er|adv|advocate|prof|capt|col|maj|lt|gen|sh|shri|smt)\.?$/i;

/** "Priya Sharma" -> "Priya S." for public lists. */
export function shortName(name) {
  const parts = String(name || "").replace(/[,;]+/g, " ").trim().split(/\s+/);
  while (parts.length > 1 && TITLE.test(parts[0])) parts.shift();
  return parts.length > 1 ? `${parts[0]} ${parts.at(-1)[0].toUpperCase()}.` : parts[0];
}

const KIND = {
  cycling: ["🚴", "ride"], running: ["🏃", "run"], hiking: ["🥾", "hike"], swimming: ["🏊", "swim"],
  triathlon: ["🏅", "triathlon"], other: ["📍", "activity"]
};
export const emoji = (ride) => (KIND[ride.category] || KIND.other)[0];
export const noun = (ride) => (KIND[ride.category] || KIND.other)[1];
const cap = (s) => s[0].toUpperCase() + s.slice(1);

const PACE_UNIT = { cycling: "km/h", running: "min/km", hiking: "km/h", swimming: "min/100 m" };
/** "25-30" -> "25–30 km/h" for a ride; a pace with its own unit is kept as typed. */
export function paceText(pace, category) {
  if (!pace) return null;
  const p = String(pace).trim().replace(/\s*-\s*/g, "–");
  return /^[\d.:–\s]+$/.test(p) && PACE_UNIT[category] ? `${p} ${PACE_UNIT[category]}` : p;
}

const BIKE = { mtb_hybrid: "MTB/Hybrid", mtb: "MTB only", road: "Road bike", any: "Any bike" };
const STYLE = { no_drop: "No-drop", racing: "Racing", drafting: "Drafting", trails: "Trails" };
export const CYCLING_NOTE = "*Note: Helmets, spare tube, front and back lights compulsory. Hydration, nutrition and some cash suggested.*";
// The last line of every post: a short safety note for the activity type (none for "other").
const NOTE = {
  cycling: CYCLING_NOTE,
  running: "*Note: Carry water. Wear something bright or reflective in the dark.*",
  hiking: "*Note: Shoes with good grip, 2 litres of water and snacks compulsory. Stay with the group.*",
  swimming: "*Note: Swim cap and goggles compulsory.*",
  open_water: "*Note: Bright swim cap and tow float compulsory. Never swim alone.*",
  triathlon: "*Note: Helmet compulsory on the bike. Bright swim cap and tow float in open water. Hydration and nutrition suggested.*"
};
export const safetyNote = (ride) => (ride.category === "swimming" && ride.variant === "open_water" ? NOTE.open_water : NOTE[ride.category] || null);
// Running surface, hiking level, swimming water.
const VARIANT = {
  running: { road: "👟 Road", trail: "👟 Trail", track: "👟 Track" },
  hiking: { easy: "⛰️ Level: Easy", moderate: "⛰️ Level: Moderate", hard: "⛰️ Level: Hard" },
  swimming: { pool: "💧 Pool", open_water: "🌊 Open water" }
};
/** "🚲 Road bike · No-drop" for cycling (either part may be missing); "👟 Trail", "⛰️ Level: Hard", "🌊 Open water" for others. */
export function bikeLine(ride) {
  if (ride.category !== "cycling") return VARIANT[ride.category]?.[ride.variant] || null;
  const parts = [BIKE[ride.bike_type], STYLE[ride.ride_style]].filter(Boolean);
  return parts.length ? `🚲 ${parts.join(" · ")}` : null;
}

function details(ride) {
  return [ride.distance_km ? `${ride.distance_km} km` : null, paceText(ride.pace, ride.category), ride.capacity ? `${ride.capacity} spots` : null].filter(Boolean).join(" · ");
}

/** The full activity details. Every post carries all of them: people don't scroll up. */
const dayText = (iso) => new Date(iso).toLocaleDateString("en-GB", { timeZone: TZ(), weekday: "short", day: "numeric", month: "short" });
const timeText = (iso) => new Date(iso).toLocaleTimeString("en-US", { timeZone: TZ(), hour: "numeric", minute: "2-digit" });
/** "Xavier's · 5:45 AM": a meeting point with its time, used when there is a midway point. */
/** "Bikers Barn · 8:00 AM": the place where family and friends meet the group. */
export const meetLabel = (ride) => `${ride.meet_point} · ${timeText(ride.meet_at)}`;
export const pointLabel = (ride, n) => n === 2 ? `${ride.meeting_point_2} · ${timeText(ride.meeting_at_2)}` : `${ride.meeting_point} · ${timeText(ride.starts_at)}`;

function body(ride) {
  // With a midway point, each point carries its own time.
  // The destination's map pin comes first, right under the title (the title names the destination):
  // it is the post's first link, so the map card shows it. No pin: the start pin leads instead.
  const lines = ride.destination_map_url ? [`🗺️ ${ride.destination_map_url}`] : [];
  lines.push(...(ride.meeting_point_2
    ? [dayText(ride.starts_at), `📍 ${pointLabel(ride, 1)}`, ...(ride.map_url ? [`🗺️ ${ride.map_url}`] : []), `📍 ${pointLabel(ride, 2)}`, ...(ride.map_url_2 ? [`🗺️ ${ride.map_url_2}`] : [])]
    : [whenText(ride.starts_at), `📍 ${ride.meeting_point}`, ...(ride.map_url ? [`🗺️ ${ride.map_url}`] : [])]));
  if (ride.meet_point && ride.meet_at) lines.push(`🎉 Family & friends: ${meetLabel(ride)}`, ...(ride.meet_map_url ? [`🗺️ ${ride.meet_map_url}`] : []));
  if (details(ride)) lines.push(details(ride));
  if (bikeLine(ride)) lines.push(bikeLine(ride));
  // The club organises; the admin who created it leads.
  if (ride.organiser_label || ride.club_name) lines.push(`Organiser: ${ride.organiser_label || ride.club_name}`);
  if (ride.organiser_name) lines.push(`Lead: ${shortName(ride.organiser_name)}`);
  if (ride.notes) lines.push("", ride.notes);
  return lines;
}

/**
 * Who's going. riders: [{id, name, user_id, join_point}] in RSVP order (id is the member's user id, or the
 * RSVP id for a guest); previous: the same shape from the last post, or null (no 🆕 marks).
 */
function going(ride, riders, previous) {
  const before = new Map((previous || []).map((r) => [r.id, r]));
  const now = new Set(riders.map((r) => r.id));
  const count = ride.capacity ? `${riders.length} / ${ride.capacity}` : `${riders.length}`;
  const full = Boolean(ride.capacity && riders.length >= ride.capacity);
  const lines = [`*${count} going*${full ? " · FULL" : ""}`];
  const line = (r, i) => {
    const tags = [r.user_id && r.user_id === ride.organiser_id ? "(lead)" : null, previous && !before.has(r.id) ? "🆕" : null].filter(Boolean).join(" ");
    return `${i}. ${shortName(r.name)}${r.guests ? ` +${r.guests}` : ""}${tags ? ` ${tags}` : ""}`;
  };
  if (ride.meeting_point_2 && riders.length) {
    // Grouped by where people join, numbered straight through, so the lead knows who waits where.
    let n = 0;
    for (const point of [1, 2]) {
      const here = riders.filter((r) => (r.join_point === 2 ? 2 : 1) === point);
      lines.push(`*${pointLabel(ride, point)} (${here.length})*`);
      for (const r of here) lines.push(line(r, ++n));
    }
  } else riders.forEach((r, i) => lines.push(line(r, i + 1)));
  if (!riders.length) lines.push("No one yet.");
  // The meet-up place: everyone expected there, and the people coming straight there.
  const meet = ride.meet_point && ride.meet_at ? ride.meet_info : null;
  if (meet) {
    const seen = new Set((previous?.direct || []).map((d) => d.id));
    lines.push("", `*${meetLabel(ride)} · ${meet.expected} expected*`);
    if (meet.direct.length) {
      lines.push("Coming straight there:");
      meet.direct.forEach((d, i) => lines.push(`${i + 1}. ${shortName(d.name)}${d.guests ? ` +${d.guests}` : ""}${previous && previous.direct && !seen.has(d.id) ? " 🆕" : ""}`));
    }
  }
  const left = previous ? previous.filter((r) => !now.has(r.id)).map((r) => shortName(r.name)) : [];
  if (left.length) lines.push("", `Dropped out: ${left.join(", ")}`);
  return { lines, full };
}

function post(header, ride, riders, previous, cta) {
  const list = going(ride, riders, previous);
  // Join link before the list, so it stays near the top however long the list gets.
  return [header, ...body(ride), "", list.full ? "👇 *Full. Tap the link to grab a spot if someone drops out.*" : cta, rideLink(ride), ...list.lines,
    "", "No need to copy/paste this list, it updates itself.", ...(safetyNote(ride) ? ["", safetyNote(ride)] : [])].join("\n");
}

export function ridePublishedText(ride, riders = []) {
  return post(`${emoji(ride)} *New ${noun(ride)}: ${ride.title}*`, ride, riders, null, "👇 *Tap the link to join.*");
}

/** After people join or drop out: the same full post, with the list marked 🆕 / Dropped out. */
export function riderListText(ride, riders, previous) {
  return post(`${emoji(ride)} *${ride.title}*`, ride, riders, previous, "👇 *Tap the link to join or drop out.*");
}

/** Time or place changed: the same full post, headed as a change. */
export function rideUpdatedText(ride, riders = []) {
  return post(`✏️ *${cap(noun(ride))} changed: ${ride.title}*`, ride, riders, null, "👇 *Tap the link to join or drop out.*");
}

export function rideCancelledText(ride) {
  const lines = [`❌ *Cancelled: ${ride.title}* (${whenText(ride.starts_at, { short: true })})`];
  if (ride.cancel_reason) lines.push(`Reason: ${ride.cancel_reason}`);
  return lines.join("\n");
}

export const photosLink = (ride) => `${rideLink(ride)}/photos`;
export const mediaText = (ride) => `📸 *${ride.title}* photos and videos: add yours in full quality, or download everyone's. Here for 1 day:\n${photosLink(ride)}`;
export const mediaDirectText = (ride, name) => {
  const first = String(name || "").trim().split(/\s+/)[0];
  return `Hi${first ? ` ${first}` : ""}! 🙌 Thanks for joining *${ride.title}*.\n\n📸 Add your photos and videos in full quality, or grab everyone else's:\n${photosLink(ride)}\n\nKept for 1 day only.`;
};
export const testText = (clubName) => `✅ PaceUp is connected. ${clubName} activities and participant lists will be posted in this group.`;

// WhatsApp cuts a picture's caption at about 1,024 characters. A post that fits goes as the caption. A longer one
// (long notes, a big list) sends the picture with just its title line, then the whole post as a normal message,
// so every name stays on the list.
export const CAPTION_MAX = 1000;
export function splitForImage(text, max = CAPTION_MAX) {
  if (text.length <= max) return { caption: text, followUp: null };
  return { caption: text.split("\n")[0], followUp: text };
}
