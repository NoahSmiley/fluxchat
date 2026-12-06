import { useId, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { PanelBottom, PanelLeft, PanelRight, PanelTop, Plus } from "lucide-react";
import { useUIStore, type SidebarPosition } from "@/stores/ui.js";
import { PRESET_THEMES, LIMINAL_THEME, THEME_KEYS, type ActiveTheme, type ThemeColors } from "@/lib/themes.js";
import { Button, Input, SegmentedControl, Select, type SegmentOption } from "@/components/ui/index.js";
import { SettingsRow, SettingsSection, ToggleRow } from "./SettingsSection.js";

const SIDEBAR_POSITIONS: SegmentOption<SidebarPosition>[] = [
  { value: "left", label: "Left", icon: <PanelLeft /> },
  { value: "top", label: "Top", icon: <PanelTop /> },
  { value: "right", label: "Right", icon: <PanelRight /> },
  { value: "bottom", label: "Bottom", icon: <PanelBottom /> },
];

/** What each theme variable paints, in the words the editor uses. */
const LABELS: Record<keyof ThemeColors, string> = {
  "--bg-primary": "Background",
  "--bg-secondary": "Sidebars",
  "--bg-tertiary": "Raised surfaces",
  "--bg-hover": "Hover",
  "--bg-input": "Fields",
  "--text-primary": "Text",
  "--text-secondary": "Secondary text",
  "--text-muted": "Muted text",
  "--accent": "Accent",
  "--accent-hover": "Accent hover",
  "--danger": "Danger",
  "--border": "Hairlines",
  "--radius": "Cards and menus",
  "--radius-lg": "Dialogs",
};

const RADIUS_KEYS: (keyof ThemeColors)[] = ["--radius", "--radius-lg"];
const COLOR_KEYS = THEME_KEYS.filter((k) => !RADIUS_KEYS.includes(k));
/** Up to this many themes show as a segmented control; more become a list. */
const MAX_THEME_SEGMENTS = 4;
const HEX = /^#[0-9a-f]{6}$/i;

/** A theme's ground with its accent in the corner: the two colors that identify it. */
function ThemeSwatch({ colors }: { colors: ThemeColors }) {
  return (
    <span className="theme-swatch" style={{ "--swatch-bg": colors["--bg-primary"], "--swatch-accent": colors["--accent"] }} aria-hidden="true" />
  );
}

const themeKey = (theme: ActiveTheme) => `${theme.type}:${theme.id}`;

function ThemePicker() {
  const { activeTheme, setActiveTheme, customThemes, addCustomTheme } = useUIStore(useShallow((s) => ({
    activeTheme: s.activeTheme, setActiveTheme: s.setActiveTheme, customThemes: s.customThemes, addCustomTheme: s.addCustomTheme,
  })));
  const id = useId();
  const themes = [...PRESET_THEMES, ...customThemes];
  const options = themes.map((t) => ({ value: themeKey(t), label: t.name || "Untitled", icon: <ThemeSwatch colors={t.colors} /> }));
  const byKey = new Map(themes.map((t) => [themeKey(t), t]));
  const choose = (key: string) => {
    const theme = byKey.get(key);
    if (theme) setActiveTheme(theme.type === "preset" ? { type: "preset", id: theme.id } : { type: "custom", id: theme.id });
  };

  function createTheme() {
    const newId = `custom-${Date.now()}`;
    addCustomTheme({ type: "custom", id: newId, name: "Custom", colors: { ...LIMINAL_THEME.colors } });
    setActiveTheme({ type: "custom", id: newId });
  }

  // Liminal alone needs no picker: there is nothing to pick until you make a theme.
  return (
    <SettingsRow
      label="Theme"
      description="Liminal is graphite with cyan."
      htmlFor={themes.length > MAX_THEME_SEGMENTS ? id : undefined}
    >
      <div className="settings-actions">
        {themes.length > 1 && themes.length <= MAX_THEME_SEGMENTS && (
          <SegmentedControl aria-label="Theme" value={themeKey(activeTheme)} onChange={choose} options={options} />
        )}
        {themes.length > MAX_THEME_SEGMENTS && (
          <Select id={id} aria-label="Theme" value={themeKey(activeTheme)} onChange={choose} options={options} width={200} />
        )}
        <Button icon={<Plus />} onClick={createTheme}>New theme</Button>
      </div>
    </SettingsRow>
  );
}

/** A color: a swatch that opens the system picker, and the hex value to type or paste. */
function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? value;
  return (
    <div className="color-field">
      <label htmlFor={id} className="color-field-label">{label}</label>
      <div className="color-field-control">
        <span className="color-field-swatch" style={{ "--swatch": HEX.test(value) ? value : "transparent" }}>
          <input
            type="color"
            value={HEX.test(value) ? value : "#000000"}
            onChange={(e) => {
              setDraft(null);
              onChange(e.target.value);
            }}
            aria-label={`${label}, picker`}
            tabIndex={-1}
          />
        </span>
        <Input
          id={id}
          size="sm"
          className="color-field-hex"
          value={text}
          spellCheck={false}
          invalid={draft !== null && !HEX.test(draft)}
          onChange={(e) => {
            const next = e.target.value.trim();
            setDraft(next);
            if (HEX.test(next)) onChange(next.toLowerCase());
          }}
          onBlur={() => setDraft(null)}
        />
      </div>
    </div>
  );
}

function CustomThemeEditor({ themeId }: { themeId: string }) {
  const { theme, updateCustomTheme, deleteCustomTheme } = useUIStore(useShallow((s) => ({
    theme: s.customThemes.find((t) => t.id === themeId),
    updateCustomTheme: s.updateCustomTheme,
    deleteCustomTheme: s.deleteCustomTheme,
  })));
  const nameId = useId();
  if (!theme) return null;

  const setValue = (key: keyof ThemeColors, value: string) =>
    updateCustomTheme(themeId, { colors: { ...theme.colors, [key]: value } });

  return (
    <SettingsSection label="Custom theme">
      <SettingsRow label="Name" htmlFor={nameId}>
        <Input
          id={nameId}
          className="settings-field"
          value={theme.name}
          onChange={(e) => updateCustomTheme(themeId, { name: e.target.value })}
          placeholder="Theme name"
        />
      </SettingsRow>
      <SettingsRow
        label="Colors"
        description="Every surface, line and text color in Flux comes from these."
        below={
          <div className="color-grid">
            {COLOR_KEYS.map((key) => (
              <ColorField key={key} label={LABELS[key]} value={theme.colors[key]} onChange={(v) => setValue(key, v)} />
            ))}
          </div>
        }
      />
      <SettingsRow
        label="Corners"
        description="Corner radius in px. 0px is square."
        below={
          <div className="color-grid">
            {RADIUS_KEYS.map((key) => (
              <RadiusField key={key} label={LABELS[key]} value={theme.colors[key]} onChange={(v) => setValue(key, v)} />
            ))}
          </div>
        }
      />
      <SettingsRow label="Delete theme" description="Switches back to Liminal.">
        <Button variant="danger" onClick={() => deleteCustomTheme(themeId)}>Delete theme</Button>
      </SettingsRow>
    </SettingsSection>
  );
}

function RadiusField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const id = useId();
  return (
    <div className="color-field">
      <label htmlFor={id} className="color-field-label">{label}</label>
      <Input id={id} size="sm" className="color-field-hex" value={value} onChange={(e) => onChange(e.target.value)} placeholder="12px" spellCheck={false} />
    </div>
  );
}

export function AppearanceTab() {
  const { activeTheme, sidebarPosition, setSidebarPosition, highlightOwnMessages, setHighlightOwnMessages } = useUIStore(useShallow((s) => ({
    activeTheme: s.activeTheme,
    sidebarPosition: s.sidebarPosition, setSidebarPosition: s.setSidebarPosition,
    highlightOwnMessages: s.highlightOwnMessages, setHighlightOwnMessages: s.setHighlightOwnMessages,
  })));

  return (
    <>
      <SettingsSection label="Theme">
        <ThemePicker />
      </SettingsSection>

      {activeTheme.type === "custom" && <CustomThemeEditor themeId={activeTheme.id} />}

      <SettingsSection label="Layout">
        <SettingsRow label="Sidebar position" description="The edge of the window the avatar rail sits on.">
          <SegmentedControl aria-label="Sidebar position" value={sidebarPosition} onChange={setSidebarPosition} options={SIDEBAR_POSITIONS} />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection label="Messages">
        <ToggleRow
          label="Highlight your messages"
          description="A faint background on messages you sent."
          checked={highlightOwnMessages}
          onChange={setHighlightOwnMessages}
        />
      </SettingsSection>
    </>
  );
}
