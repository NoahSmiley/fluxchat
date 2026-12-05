import type { ReactNode } from "react";
import samplePhoto from "../assets/sample-photo.jpg";

/** One primitive's block: an 11px section label, a title, and rows of specimens. */
export function Section({ id, title, note, children }: { id: string; title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} className="sc-section">
      <header className="sc-section-head">
        <h2 className="sc-section-title">{title}</h2>
        {note && <p className="sc-section-note">{note}</p>}
      </header>
      {children}
    </section>
  );
}

/** A labelled row of specimens. */
export function Row({ label, children, wrap = true }: { label: string; children: ReactNode; wrap?: boolean }) {
  return (
    <div className="sc-row">
      <div className="sc-row-label">{label}</div>
      <div className="sc-row-items" data-wrap={wrap || undefined}>{children}</div>
    </div>
  );
}

/** One specimen with a caption under it. */
export function Item({ caption, children }: { caption?: string; children: ReactNode }) {
  return (
    <div className="sc-item">
      <div className="sc-item-body">{children}</div>
      {caption && <span className="sc-caption">{caption}</span>}
    </div>
  );
}

/** A local photo, so the showcase never fetches anything. */
export const SAMPLE_PHOTO = samplePhoto;
