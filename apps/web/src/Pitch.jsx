// Selling PaceUp to athletes who might run a club of their own. One short line per block (UI TONE).
import { useState } from "react";

export const CLUBS_ON_PACEUP = "590+";

/** Signed-out home: the headline on the art. */
export function HomePitch() {
  return (
    <div className="hero">
      <h1>Got a club?<br />Bring it to PaceUp.</h1>
      <p className="lead">Activities post themselves in your WhatsApp group. Members join in one tap.</p>
      <div className="home-go"><a className="button-link glow" href="/start?from=home">Bring your club</a><span>Absolutely free. For life.</span></div>
    </div>
  );
}

const nextSunday = () => { const d = new Date(); d.setDate(d.getDate() + (7 - d.getDay())); return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }); };

/** A sample activity to tap, so people feel how joining works: your line runs out to meet the others. */
export function TryIt({ going, joined, onToggle }) {
  const [when] = useState(nextSunday);
  return (
    <section className="glass home-panel" aria-label="Try it">
      <div className="home-demo">
        <div><strong>Sunday sunrise 10K</strong><small>{when}, 5:45 AM</small></div>
        <div><strong>{going + (joined ? 1 : 0)} going</strong><small>Each line is a person</small></div>
      </div>
      <button type="button" className="secondary-button" aria-pressed={joined} onClick={onToggle}>{joined ? "You're in. Tap to drop out" : "Try it: I'm in"}</button>
    </section>
  );
}

/** Activity page, once the athlete has joined (or joining is closed). Never shown to the club's admins. */
export function ActivityPitch() {
  return (
    <div className="pane pitch-card">
      <p><b>Got a club of your own?</b> {CLUBS_ON_PACEUP} clubs run on PaceUp. Free for life.</p>
      <a className="button-link secondary-button" href="/start?from=activity">Bring your club</a>
    </div>
  );
}
