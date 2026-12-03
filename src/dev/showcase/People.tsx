import { useCallback, useRef, useState } from "react";
import { Avatar, Badge, Kbd, Slider, Spinner, type AvatarStatus } from "@/components/ui/index.js";
import { Item, Row, SAMPLE_PHOTO, Section } from "./parts.js";

const SIZES = [20, 24, 32, 40, 52, 72, 80];
const STATUSES: AvatarStatus[] = ["online", "idle", "dnd", "offline"];

/**
 * A stand-in for a live voice level: phrases of 1 to 2.5 s separated by pauses, with a syllable
 * rhythm inside each phrase. Demo input only; the Avatar just follows whatever level it is given.
 */
function useSimulatedSpeech(seed: number): () => number {
  const state = useRef({ talking: seed % 2 === 0, until: 0 });
  return useCallback(() => {
    const now = performance.now();
    const s = state.current;
    if (now > s.until) {
      s.talking = !s.talking;
      s.until = now + (s.talking ? 1000 + Math.random() * 1500 : 600 + Math.random() * 1600);
    }
    if (!s.talking) return 0;
    const syllable = 0.5 + 0.5 * Math.sin((now / 1000) * 2 * Math.PI * 4.3 + seed + Math.sin(now / 290));
    return Math.min(1, 0.2 + 0.7 * syllable * (0.75 + 0.25 * Math.random()));
  }, [seed]);
}

function LiveSpeaker({ name, src, seed }: { name: string; src?: string; seed: number }) {
  const level = useSimulatedSpeech(seed);
  return (
    <Item caption={name}>
      <div className="sc-tile">
        <Avatar name={name} src={src} size={72} level={level} decorative />
        <span className="type-sm">{name}</span>
      </div>
    </Item>
  );
}

export function AvatarSection() {
  const [manual, setManual] = useState(60);
  return (
    <Section id="avatar" title="Avatar" note="Photo or initials on graphite, presence dot cut out of the surface (--avatar-cutout), and a speaking ring whose width and opacity follow the level, smoothed.">
      <Row label="Sizes">
        {SIZES.map((size) => (
          <Item key={size} caption={`${size}`}>
            <Avatar name={size % 2 ? "Tim Smiley" : "noah"} src={size >= 40 ? SAMPLE_PHOTO : undefined} size={size} />
          </Item>
        ))}
      </Row>
      <Row label="Status">
        {STATUSES.map((status) => (
          <Item key={status} caption={status}>
            <Avatar name="noah" size={40} status={status} />
          </Item>
        ))}
        <Item caption="photo, online"><Avatar name="noah" src={SAMPLE_PHOTO} size={40} status="online" /></Item>
        <Item caption="broken photo"><Avatar name="Ada Lovelace" src="/missing.png" size={40} status="idle" /></Item>
        <Item caption="on a sidebar">
          <div className="sc-cutout-demo"><Avatar name="noah" size={36} status="dnd" /></div>
        </Item>
      </Row>
      <Row label="Ring levels">
        {[0, 0.15, 0.4, 0.7, 1].map((level) => (
          <Item key={level} caption={`level ${level}`}>
            <div className="sc-ring-slot"><Avatar name="noah" src={SAMPLE_PHOTO} size={52} level={level} /></div>
          </Item>
        ))}
        <Item caption="24px at 1"><div className="sc-ring-slot"><Avatar name="Tim" size={24} level={1} /></div></Item>
      </Row>
      <Row label="Live">
        <LiveSpeaker name="noah" src={SAMPLE_PHOTO} seed={1} />
        <LiveSpeaker name="Tim Smiley" seed={2} />
        <LiveSpeaker name="ada" seed={5} />
        <Item caption={`manual ${manual}%`}>
          <div className="sc-tile">
            <Avatar name="manual" size={72} level={manual / 100} decorative />
            <Slider value={manual} onChange={setManual} aria-label="Level" className="sc-w-120" />
          </div>
        </Item>
      </Row>
    </Section>
  );
}

export function BadgeSection() {
  return (
    <Section id="badge" title="Badge" note="Labels are soft, counts are solid pills, dots mark something new. Mention amber is for mentions of you only.">
      <Row label="Labels">
        <Item caption="neutral"><Badge>Owner</Badge></Item>
        <Item caption="accent"><Badge tone="accent">Live</Badge></Item>
        <Item caption="danger"><Badge tone="danger">Muted</Badge></Item>
        <Item caption="mention"><Badge tone="mention">@you</Badge></Item>
        <Item caption="solid accent"><Badge tone="accent" variant="solid">New</Badge></Item>
      </Row>
      <Row label="Counts">
        <Item caption="neutral"><Badge count={3} /></Item>
        <Item caption="accent"><Badge count={12} tone="accent" /></Item>
        <Item caption="mention"><Badge count={2} tone="mention" /></Item>
        <Item caption="danger 99+"><Badge count={240} tone="danger" /></Item>
        <Item caption="soft"><Badge count={7} variant="soft" tone="accent" /></Item>
      </Row>
      <Row label="Dots">
        <Item caption="accent"><Badge dot tone="accent" /></Item>
        <Item caption="mention"><Badge dot tone="mention" /></Item>
        <Item caption="neutral"><Badge dot /></Item>
      </Row>
    </Section>
  );
}

export function KbdSection() {
  return (
    <Section id="kbd" title="Kbd and Spinner" note="Shortcuts are written once (Mod+K) and named per platform: ⌘ on macOS, Ctrl elsewhere.">
      <Row label="Kbd">
        <Item caption="single"><Kbd>Esc</Kbd></Item>
        <Item caption="Mod+K"><Kbd shortcut="Mod+K" /></Item>
        <Item caption="Mod+Shift+M"><Kbd shortcut="Mod+Shift+M" /></Item>
        <Item caption="Alt+ArrowUp"><Kbd shortcut="Alt+ArrowUp" /></Item>
        <Item caption="in text"><span className="type-sm sc-muted">Press <Kbd>Enter</Kbd> to send, <Kbd shortcut="Shift+Enter" /> for a new line</span></Item>
      </Row>
      <Row label="Spinner">
        <Item caption="16"><Spinner /></Item>
        <Item caption="24, accent"><span style={{ color: "var(--accent)" }}><Spinner size={24} /></span></Item>
      </Row>
    </Section>
  );
}
