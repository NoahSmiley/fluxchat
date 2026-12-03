import { Row, Section } from "./parts.js";

const THEME_COLORS = [
  "--bg-primary", "--bg-secondary", "--bg-tertiary", "--bg-hover", "--bg-input", "--border",
  "--text-primary", "--text-secondary", "--text-muted", "--accent", "--accent-hover", "--danger",
];
const DERIVED_COLORS = [
  "--accent-soft", "--accent-line", "--on-accent", "--danger-soft", "--mention", "--mention-soft",
  "--status-online", "--status-idle", "--status-dnd", "--status-offline", "--speaking", "--scrim",
  "--bg-modifier-hover", "--bg-modifier-active", "--selection",
];

const TYPE_SCALE: [string, string, string][] = [
  ["type-3xl", "30 / 36, 600", "Display: sign-in, channel start"],
  ["type-2xl", "22 / 28, 600", "Page titles"],
  ["type-xl", "18 / 24, 600", "Panel and modal titles"],
  ["type-lg", "15 / 22, 400", "Message body: the quick brown fox jumps over the lazy dog."],
  ["type-md", "14 / 20, 400", "Settings rows and default UI text"],
  ["type-sm", "13 / 18, 400", "Sidebar rows, menus, buttons, inputs"],
  ["type-xs", "12 / 16, 400", "Timestamps, meta, badges: 3:41 PM, 42 ms"],
  ["type-2xs", "11 / 16, 600", "Section label"],
];

const SPACES = ["--space-1", "--space-2", "--space-3", "--space-4", "--space-5", "--space-6", "--space-8", "--space-10", "--space-12"];
const RADII = ["--radius-xs", "--radius-sm", "--radius-md", "--radius", "--radius-lg", "--radius-pill"];
const LAYERS: [string, string][] = [
  ["--z-sticky", "10: sticky headers, toolbars over rows"],
  ["--z-rail", "20: sidebars over the main column"],
  ["--z-dropdown", "100: menus, listboxes, autocomplete"],
  ["--z-popover", "200: popovers, cards, pickers"],
  ["--z-modal", "300: dialogs and their scrim"],
  ["--z-toast", "400: toasts"],
  ["--z-tooltip", "500: tooltips"],
];
const MOTION: [string, string][] = [
  ["--dur-1", "90ms: hover, press"],
  ["--dur-2", "150ms: menus, popovers, toggles"],
  ["--dur-3", "220ms: modals, panels"],
  ["--dur-4", "320ms: layout changes"],
  ["--ease-out", "arriving"],
  ["--ease-in", "leaving (exits run at 70%)"],
  ["--ease-in-out", "moving"],
];

function Swatch({ token }: { token: string }) {
  return (
    <div className="sc-swatch">
      <span className="sc-swatch-chip" style={{ background: `var(${token})` }} />
      <code>{token}</code>
    </div>
  );
}

export function TokensSection() {
  return (
    <Section id="tokens" title="Tokens" note="Theme API (14 variables) on top; everything else derives from it in src/styles/base.css.">
      <Row label="Theme colors">
        {THEME_COLORS.map((t) => <Swatch key={t} token={t} />)}
      </Row>
      <Row label="Derived">
        {DERIVED_COLORS.map((t) => <Swatch key={t} token={t} />)}
      </Row>
      <Row label="Type" wrap={false}>
        <div className="sc-type-list">
          {TYPE_SCALE.map(([cls, spec, sample]) => (
            <div key={cls} className="sc-type-row">
              <code className="sc-type-spec">{cls.replace("type-", "--font-")} <span>{spec}</span></code>
              <span className={cls}>{sample}</span>
            </div>
          ))}
          <div className="sc-type-row">
            <code className="sc-type-spec">tabular-nums <span>numbers that update</span></code>
            <span className="type-md tabular-nums">11:11 PM &nbsp; 108 ms &nbsp; 100%</span>
          </div>
        </div>
      </Row>
      <Row label="Space">
        {SPACES.map((t) => (
          <div key={t} className="sc-space">
            <span className="sc-space-bar" style={{ width: `var(${t})` }} />
            <code>{t}</code>
          </div>
        ))}
      </Row>
      <Row label="Radius">
        {RADII.map((t) => (
          <div key={t} className="sc-radius">
            <span className="sc-radius-box" style={{ borderRadius: `var(${t})` }} />
            <code>{t}</code>
          </div>
        ))}
      </Row>
      <Row label="Elevation">
        <div className="sc-elevation" style={{ boxShadow: "var(--shadow-popover)" }}><code>--shadow-popover</code></div>
        <div className="sc-elevation" style={{ boxShadow: "var(--shadow-modal)", borderRadius: "var(--radius-lg)" }}><code>--shadow-modal</code></div>
      </Row>
      <Row label="Layers" wrap={false}>
        <dl className="sc-defs">
          {LAYERS.map(([t, d]) => <div key={t}><dt><code>{t}</code></dt><dd>{d}</dd></div>)}
        </dl>
      </Row>
      <Row label="Motion" wrap={false}>
        <dl className="sc-defs">
          {MOTION.map(([t, d]) => <div key={t}><dt><code>{t}</code></dt><dd>{d}</dd></div>)}
        </dl>
      </Row>
    </Section>
  );
}
