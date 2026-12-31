// The frame every screen shares: the art behind, the PaceUp mark and club name on top, the footer below.
import { Pack } from "./Pack.jsx";

export const Endorse = () => <>PaceUp by <a href="https://nobrand.in" target="_blank" rel="noopener noreferrer">Nobrand Global</a>®</>;

export function Brand({ name = "PaceUp" }) {
  return <a className="brand" href="/" aria-label="PaceUp home"><span className="mark" aria-hidden="true">P</span><span className="brand-name">{name || "PaceUp"}</span></a>;
}

/**
 * art: props for the Pack, or null for a plain dark page. left/right fill the top bar.
 * The art stays still while the page scrolls over it.
 */
export function Page({ art = {}, name, left, right, className = "", footer = true, children }) {
  return (
    <main className={`page ${className}`}>
      {art && <div className="art" aria-hidden="true"><Pack {...art} /></div>}
      <div className="page-in">
        <header className="top">{left || <Brand name={name} />}{right}</header>
        {children}
        {footer && <footer className="foot"><Endorse /></footer>}
      </div>
    </main>
  );
}
