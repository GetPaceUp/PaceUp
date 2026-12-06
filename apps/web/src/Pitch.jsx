// Selling PaceUp to athletes who might run a club of their own. One short line per block (UI TONE).
export const CLUBS_ON_PACEUP = "590+";

/** Signed-out home: the pitch sits where the old hero was; sign-in stays on the right. */
export function HomePitch() {
  return (
    <div className="hero pitch">
      <p className="eyebrow">{CLUBS_ON_PACEUP} CLUBS ACROSS INDIA</p>
      <h1>Got a club?<br /><span>Bring it to PaceUp.</span></h1>
      <ul className="pitch-points">
        <li><b>📣</b> Activities post themselves in your WhatsApp group.</li>
        <li><b>👆</b> Members join in one tap. No app, no sign-in.</li>
        <li><b>⭐</b> See who shows up, and who doesn't.</li>
      </ul>
      <p className="pitch-free">Absolutely free. For life.</p>
      <a className="button-link pitch-button" href="/start?from=home">Bring your club to PaceUp</a>
    </div>
  );
}

/** Activity page, once the athlete has joined (or joining is closed). Never shown to the club's admins. */
export function ActivityPitch() {
  return (
    <div className="pitch-card">
      <p><b>Got a club of your own?</b><br />{CLUBS_ON_PACEUP} clubs run on PaceUp. Free for life.</p>
      <a className="button-link secondary-button" href="/start?from=activity">Bring your club</a>
    </div>
  );
}
