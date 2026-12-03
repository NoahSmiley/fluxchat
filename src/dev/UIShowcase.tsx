import { useEffect, useState } from "react";
import { applyTheme } from "@/lib/applyTheme.js";
import { useUIStore } from "@/stores/ui.js";
import { SegmentedControl } from "@/components/ui/index.js";
import { TokensSection } from "./showcase/Tokens.js";
import {
  ButtonSection, IconButtonSection, InputSection, SegmentedSection, SelectSection, SliderSection, ToggleSection,
} from "./showcase/Controls.js";
import { DialogSection, MenuSection, PopoverSection, TooltipSection } from "./showcase/Overlays.js";
import { AvatarSection, BadgeSection, KbdSection } from "./showcase/People.js";
import "./showcase/showcase.css";

const NAV: [string, string][] = [
  ["tokens", "Tokens"], ["button", "Button"], ["icon-button", "IconButton"], ["tooltip", "Tooltip"],
  ["toggle", "Toggle"], ["slider", "Slider"], ["input", "Input"], ["select", "Select"],
  ["segmented", "SegmentedControl"], ["menu", "Menu"], ["dialog", "Dialog"], ["popover", "Popover"],
  ["avatar", "Avatar"], ["badge", "Badge"], ["kbd", "Kbd and Spinner"],
];

type PreviewTheme = "liminal" | "minimal";

/**
 * Every primitive in src/components/ui in every state (dev builds only, at /__ui). Hover, press
 * and focus are forced with data-force so they show at once; "Live" rows are interactive.
 */
export default function UIShowcase() {
  const [theme, setTheme] = useState<PreviewTheme>("liminal");

  // Preview a preset on the document without saving it; put the user's theme back on leaving.
  useEffect(() => {
    applyTheme({ activeTheme: { type: "preset", id: theme }, customThemes: [] });
    return () => applyTheme(useUIStore.getState());
  }, [theme]);

  return (
    <div className="sc-page">
      <nav className="sc-nav" aria-label="Primitives">
        <div className="sc-nav-title">Flux UI</div>
        <div className="sc-nav-label type-2xs">Theme</div>
        <SegmentedControl
          aria-label="Preview theme"
          size="sm"
          fullWidth
          value={theme}
          onChange={setTheme}
          options={[{ value: "liminal", label: "Liminal" }, { value: "minimal", label: "Minimal" }]}
        />
        <div className="sc-nav-label type-2xs">Primitives</div>
        {NAV.map(([id, label]) => <a key={id} className="sc-nav-link" href={`#${id}`}>{label}</a>)}
      </nav>
      <main className="sc-main">
        <header className="sc-hero">
          <h1 className="type-2xl">Primitives</h1>
          <p className="type-md sc-muted">
            src/components/ui. Built only from the tokens in src/styles/base.css; docs/DESIGN.md has the rules and the API notes.
          </p>
        </header>
        <TokensSection />
        <ButtonSection />
        <IconButtonSection />
        <TooltipSection />
        <ToggleSection />
        <SliderSection />
        <InputSection />
        <SelectSection />
        <SegmentedSection />
        <MenuSection />
        <DialogSection />
        <PopoverSection />
        <AvatarSection />
        <BadgeSection />
        <KbdSection />
      </main>
    </div>
  );
}
