import { useShallow } from "zustand/react/shallow";
import { useUIStore, type SidebarPosition, type AppBorderStyle } from "@/stores/ui.js";
import { PRESET_THEMES, LIMINAL_THEME, THEME_COLOR_LABELS, type ActiveTheme, type ThemeColors } from "@/lib/themes.js";
import { SettingsCard, SettingsRow, ToggleSwitch } from "./SettingsCard.js";

const SIDEBAR_POSITIONS: { value: SidebarPosition; label: string }[] = [
  { value: "left", label: "Left" },
  { value: "top", label: "Top" },
  { value: "right", label: "Right" },
  { value: "bottom", label: "Bottom" },
];

const APP_BORDER_STYLES: { value: AppBorderStyle; label: string }[] = [
  { value: "none", label: "None" },
  { value: "chroma", label: "Chroma" },
  { value: "pulse", label: "Pulse" },
  { value: "wave", label: "Wave" },
  { value: "ember", label: "Ember" },
  { value: "frost", label: "Frost" },
  { value: "neon", label: "Neon" },
  { value: "galaxy", label: "Galaxy" },
];

const RADIUS_KEYS: (keyof ThemeColors)[] = ["--radius", "--radius-lg"];
const COLOR_KEYS = (Object.keys(THEME_COLOR_LABELS) as (keyof ThemeColors)[]).filter((k) => !RADIUS_KEYS.includes(k));

function ThemeOption({ name, colors, active, onClick }: { name: string; colors: ThemeColors; active: boolean; onClick: () => void }) {
  return (
    <button className={`ring-style-option ${active ? "active" : ""}`} onClick={onClick}>
      <div className="theme-swatch" style={{ background: colors["--bg-primary"] }}>
        <div className="theme-swatch-accent" style={{ background: colors["--accent"] }} />
      </div>
      <span className="ring-style-label">{name}</span>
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
      <div className="ring-style-picker">
        {PRESET_THEMES.map((t) => (
          <ThemeOption key={t.id} name={t.name} colors={t.colors} active={isActive(t)} onClick={() => setActiveTheme({ type: "preset", id: t.id })} />
        ))}
        {customThemes.map((t) => (
          <ThemeOption key={t.id} name={t.name} colors={t.colors} active={isActive(t)} onClick={() => setActiveTheme({ type: "custom", id: t.id })} />
        ))}
        <button className="ring-style-option" onClick={createTheme}>
          <div className="theme-swatch theme-swatch-add">+</div>
          <span className="ring-style-label">Create</span>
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
  const { sidebarPosition, setSidebarPosition, appBorderStyle, setAppBorderStyle, highlightOwnMessages, setHighlightOwnMessages } = useUIStore(useShallow((s) => ({
    sidebarPosition: s.sidebarPosition, setSidebarPosition: s.setSidebarPosition,
    appBorderStyle: s.appBorderStyle, setAppBorderStyle: s.setAppBorderStyle,
    highlightOwnMessages: s.highlightOwnMessages, setHighlightOwnMessages: s.setHighlightOwnMessages,
  })));

  return (
    <>
      <ThemePicker />

      <SettingsCard title="Sidebar Position" description="Move the avatar sidebar to any edge of the window.">
        <div className="ring-style-picker">
          {SIDEBAR_POSITIONS.map((sp) => (
            <button
              key={sp.value}
              className={`ring-style-option ${sidebarPosition === sp.value ? "active" : ""}`}
              onClick={() => setSidebarPosition(sp.value)}
            >
              <div className={`sidebar-pos-swatch sidebar-pos-${sp.value}`}>
                <div className="sidebar-pos-bar" />
              </div>
              <span className="ring-style-label">{sp.label}</span>
            </button>
          ))}
        </div>
      </SettingsCard>

      <SettingsCard title="Messages">
        <SettingsRow label="Highlight your messages" description="Show a subtle background on messages you sent.">
          <ToggleSwitch checked={highlightOwnMessages} onChange={setHighlightOwnMessages} />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title="App Border" description="Add an animated ring border around the app window.">
        <div className="ring-style-picker">
          {APP_BORDER_STYLES.map((bs) => (
            <button
              key={bs.value}
              className={`ring-style-option ${appBorderStyle === bs.value ? "active" : ""}`}
              onClick={() => setAppBorderStyle(bs.value)}
            >
              <div className={`app-border-swatch ${bs.value !== "none" ? `app-border-swatch-${bs.value}` : ""}`} />
              <span className="ring-style-label">{bs.label}</span>
            </button>
          ))}
        </div>
      </SettingsCard>
    </>
  );
}
