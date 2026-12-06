import { describe, it, expect, vi } from "vitest";
import { act, useState } from "react";
import { Avatar } from "@/components/ui/Avatar.js";
import { Badge } from "@/components/ui/Badge.js";
import { IconButton } from "@/components/ui/IconButton.js";
import { SegmentedControl } from "@/components/ui/SegmentedControl.js";
import { Select } from "@/components/ui/Select.js";
import { Slider } from "@/components/ui/Slider.js";
import { Toggle } from "@/components/ui/Toggle.js";
import { formatShortcut, platformOf, shortcutKeys } from "@/components/ui/shortcut.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const keyOn = (el: Element, key: string) => act(() => {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
});

describe("Avatar", () => {
  it("shows initials without a photo, and names the person with their status", () => {
    render(<Avatar name="Tim Smiley" status="dnd" />);
    expect(container.querySelector(".ui-avatar-initials")?.textContent).toBe("TS");
    expect(container.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Tim Smiley, Do not disturb");
    expect(container.querySelector(".ui-avatar-status")?.getAttribute("data-status")).toBe("dnd");
  });

  it("loads an avatar the server keeps from the server this app talks to", () => {
    const name = `${"5e".repeat(32)}.gif`;
    render(<Avatar name="noah" src={`https://flux.athion.me/api/profile-images/${name}`} />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(`/api/profile-images/${name}`);
  });

  it("falls back to initials when the photo fails, and reads invisible as offline", () => {
    render(<Avatar name="noah" src="/missing.png" status="invisible" />);
    act(() => {
      container.querySelector("img")!.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".ui-avatar-initials")?.textContent).toBe("N");
    expect(container.querySelector(".ui-avatar-status")?.getAttribute("data-status")).toBe("offline");
  });

  it("has a speaking ring only when given a level, and is hidden from screen readers when decorative", () => {
    render(
      <>
        <Avatar name="a" decorative />
        <Avatar name="b" level={() => 0.5} />
      </>,
    );
    const [plain, speaking] = container.querySelectorAll(".ui-avatar");
    expect(plain.getAttribute("aria-hidden")).toBe("true");
    expect(plain.querySelector(".ui-avatar-ring")).toBeNull();
    expect(speaking.querySelector(".ui-avatar-ring")).not.toBeNull();
  });
});

describe("Toggle", () => {
  it("is a switch that flips on click", () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onChange={onChange} aria-label="Noise suppression" />);
    const toggle = container.querySelector('[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    act(() => (toggle as HTMLElement).click());
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe("SegmentedControl", () => {
  function Harness() {
    const [value, setValue] = useState<"left" | "top" | "right">("left");
    return (
      <SegmentedControl
        aria-label="Sidebar position"
        value={value}
        onChange={setValue}
        options={[
          { value: "left", label: "Left" },
          { value: "top", label: "Top", disabled: true },
          { value: "right", label: "Right" },
        ]}
      />
    );
  }

  it("is a radio group whose arrow keys move the choice, skipping disabled options", () => {
    render(<Harness />);
    const group = container.querySelector('[role="radiogroup"]')!;
    const radios = () => [...container.querySelectorAll<HTMLElement>('[role="radio"]')];
    expect(group.getAttribute("aria-label")).toBe("Sidebar position");
    expect(radios().map((r) => r.tabIndex)).toEqual([0, -1, -1]);

    keyOn(radios()[0], "ArrowRight");
    expect(radios()[2].getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radios()[2]);
    keyOn(radios()[2], "ArrowRight");
    expect(radios()[0].getAttribute("aria-checked")).toBe("true");
  });
});

describe("Select", () => {
  function Harness({ onChange }: { onChange: (v: string) => void }) {
    const [value, setValue] = useState("opus");
    return (
      <Select
        aria-label="Codec"
        value={value}
        onChange={(v) => { setValue(v); onChange(v); }}
        options={[
          { value: "opus", label: "Opus" },
          { value: "pcm", label: "PCM", disabled: true },
          { value: "red", label: "RED" },
        ]}
      />
    );
  }

  it("opens from the keyboard, moves past disabled options and picks with Enter, keeping focus on the trigger", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = container.querySelector<HTMLElement>('[role="combobox"]')!;
    act(() => trigger.focus());

    keyOn(trigger, "ArrowDown");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const listbox = document.getElementById(trigger.getAttribute("aria-controls")!)!;
    expect(listbox.getAttribute("role")).toBe("listbox");
    expect(document.getElementById(trigger.getAttribute("aria-activedescendant")!)?.textContent).toBe("Opus");

    keyOn(trigger, "ArrowDown");
    expect(document.getElementById(trigger.getAttribute("aria-activedescendant")!)?.textContent).toBe("RED");
    keyOn(trigger, "Enter");
    expect(onChange).toHaveBeenCalledWith("red");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toBe("RED");
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on Escape without changing the value, and jumps by typing while closed", () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const trigger = container.querySelector<HTMLElement>('[role="combobox"]')!;
    act(() => trigger.focus());

    keyOn(trigger, "Enter");
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(onChange).not.toHaveBeenCalled();

    keyOn(trigger, "r");
    expect(onChange).toHaveBeenCalledWith("red");
  });
});

describe("Slider", () => {
  it("reports numbers and reads its value out formatted", () => {
    const onChange = vi.fn();
    render(<Slider value={40} onChange={onChange} max={200} formatValue={(v) => `${v}%`} showValue aria-label="Volume" />);
    const input = container.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(input.getAttribute("aria-valuetext")).toBe("40%");
    expect(container.querySelector(".ui-slider")?.getAttribute("style")).toContain("--slider-fill: 20%");
    expect(container.querySelector(".ui-slider-value")?.textContent).toBe("40%");
  });
});

describe("IconButton and Badge", () => {
  it("names an icon button by its label and marks a pressed toggle", () => {
    render(<IconButton label="Mute" icon={<svg />} pressed shortcut="Mod+Shift+M" />);
    const button = container.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe("Mute");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Mod+Shift+M");
  });

  it("caps counts", () => {
    render(<Badge count={120} tone="mention" />);
    expect(container.textContent).toBe("99+");
  });
});

describe("shortcuts", () => {
  it("names keys for macOS and for everything else", () => {
    expect(formatShortcut("Mod+Shift+K", true)).toBe("⌘⇧K");
    expect(formatShortcut("Mod+Shift+K", false)).toBe("Ctrl+Shift+K");
    expect(shortcutKeys("Mod++", false)).toEqual(["Ctrl", "+"]);
    expect(shortcutKeys("Alt+ArrowUp", true)).toEqual(["⌥", "↑"]);
  });
});

describe("platform", () => {
  it("tells macOS, Windows and Linux webviews apart", () => {
    expect(platformOf("MacIntel", "")).toBe("mac");
    expect(platformOf("Win32", "")).toBe("windows");
    expect(platformOf("Linux x86_64", "")).toBe("linux");
    expect(platformOf("", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0")).toBe("windows");
  });
});
