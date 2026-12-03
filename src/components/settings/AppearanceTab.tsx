import { useShallow } from "zustand/react/shallow";
import { PanelBottom, PanelLeft, PanelRight, PanelTop } from "lucide-react";
import { useUIStore, type SidebarPosition } from "@/stores/ui.js";
import { PRESET_THEMES, LIMINAL_THEME, THEME_COLOR_LABELS, THEME_KEYS, type ActiveTheme, type ThemeColors } from "@/lib/themes.js";
import { SegmentedControl, type SegmentOption } from "@/components/ui/index.js";
import { SettingsCard, SettingsRow, ToggleSwitch } from "./SettingsCard.js";

const SIDEBAR_POSITIONS: SegmentOption<SidebarPosition>[] = [
  { value: "left", label: "Left", icon: <PanelLeft /> },
  { value: "top", label: "Top", icon: <PanelTop /> },
  { value: "right", label: "Right", icon: <PanelRight /> },
  { value: "bottom", label: "Bottom", icon: <PanelBottom /> },
];

const RADIUS_KEYS: (keyof ThemeColors)[] = ["--radius", "--radius-lg"];
const COLOR_KEYS = THEME_KEYS.filter((k) => !RADIUS_KEYS.includes(k));

function ThemeOption({ name, colors, active, onClick }: { name: string; colors: ThemeColors; active: boolean; onClick: () => void }) {
  return (
    <button className={`choice-tile ${active ? "active" : ""}`} onClick={onClick}>
      <div className="theme-swatch" style={{ background: colors["--bg-primary"] }}>
        <div className="theme-swatch-accent" style={{ background: colors["--accent"] }} />
      </div>
      <span className="choice-tile-label">{name}</span>
    </button>
  );
}

function ThemePicker() {
  const { activeTheme, setActiveTheme, customThemes, addCustomTheme } = useUIStore(useShallow((s) => ({
    activeTheme: s.activeTheme, setActiveTheme: s.setActiveTheme, customThemes: s.customThemes, addCustomTheme: s.addCustomTheme,
  })));
  const isActive = (theme: ActiveTheme) => activeTheme.type === theme.type && activeTheme.id === theme.id;

  function createTheme() {
    const id = `custom-${Date.now()}`;
    addCustomTheme({ type: "custom", id, name: "Custom", colors: { ...LIMINAL_THEME.colors } });
    setActiveTheme({ type: "custom", id });
  }

  return (
    <SettingsCard title="Theme" description="Choose a visual theme or create your own.">
      <div className="choice-tiles">
        {PRESET_THEMES.map((t) => (
          <ThemeOption key={t.id} name={t.name} colors={t.colors} active={isActive(t)} onClick={() => setActiveTheme({ type: "preset", id: t.id })} />
        ))}
        {customThemes.map((t) => (
          <ThemeOption key={t.id} name={t.name} colors={t.colors} active={isActive(t)} onClick={() => setActiveTheme({ type: "custom", id: t.id })} />
        ))}
        <button className="choice-tile" onClick={createTheme}>
          <div className="theme-swatch theme-swatch-add">+</div>
          <span className="choice-tile-label">Create</span>
        </button>
      </div>
      {activeTheme.type === "custom" && <CustomThemeEditor themeId={activeTheme.id} />}
    </SettingsCard>
  );
}

function CustomThemeEditor({ themeId }: { themeId: string }) {
  const { theme, updateCustomTheme, deleteCustomTheme } = useUIStore(useShallow((s) => ({
    theme: s.customThemes.find((t) => t.id === themeId),
    updateCustomTheme: s.updateCustomTheme,
    deleteCustomTheme: s.deleteCustomTheme,
  })));
  if (!theme) return null;

  const setValue = (key: keyof ThemeColors, value: string) =>
    updateCustomTheme(themeId, { colors: { ...theme.colors, [key]: value } });

  return (
    <div className="custom-theme-editor">
      <div className="custom-theme-name-row">
        <input
          type="text"
          className="custom-theme-name-input"
          value={theme.name}
          onChange={(e) => updateCustomTheme(themeId, { name: e.target.value })}
          placeholder="Theme name"
        />
      </div>
      <div className="custom-theme-colors-grid">
        {COLOR_KEYS.map((key) => (
          <label key={key} className="custom-theme-color-row">
            <span className="custom-theme-color-label">{THEME_COLOR_LABELS[key]}</span>
            <input type="color" className="custom-theme-color-input" value={theme.colors[key]} onChange={(e) => setValue(key, e.target.value)} />
          </label>
        ))}
      </div>
      <div className="custom-theme-radius-row">
        {RADIUS_KEYS.map((key) => (
          <label key={key} className="custom-theme-color-row">
            <span className="custom-theme-color-label">{THEME_COLOR_LABELS[key]}</span>
            <input
              type="text"
              className="custom-theme-radius-input"
              value={theme.colors[key]}
              onChange={(e) => setValue(key, e.target.value)}
              placeholder="12px"
            />
          </label>
        ))}
      </div>
      <button className="custom-theme-delete" onClick={() => deleteCustomTheme(themeId)}>Delete Theme</button>
    </div>
  );
}

export function AppearanceTab() {
  const { sidebarPosition, setSidebarPosition, highlightOwnMessages, setHighlightOwnMessages } = useUIStore(useShallow((s) => ({
    sidebarPosition: s.sidebarPosition, setSidebarPosition: s.setSidebarPosition,
    highlightOwnMessages: s.highlightOwnMessages, setHighlightOwnMessages: s.setHighlightOwnMessages,
  })));

  return (
    <>
      <ThemePicker />

      <SettingsCard title="Sidebar Position" description="Move the avatar sidebar to any edge of the window.">
        <SegmentedControl
          aria-label="Sidebar position"
          value={sidebarPosition}
          onChange={setSidebarPosition}
          options={SIDEBAR_POSITIONS}
        />
      </SettingsCard>

      <SettingsCard title="Messages">
        <SettingsRow label="Highlight your messages" description="Show a subtle background on messages you sent.">
          <ToggleSwitch checked={highlightOwnMessages} onChange={setHighlightOwnMessages} />
        </SettingsRow>
      </SettingsCard>
    </>
  );
}
