import { describe, it, expect, vi } from "vitest";
import { act, useState } from "react";
import { Popover } from "@/components/ui/Popover.js";
import { render, root, setupRender } from "@/test/render.js";

setupRender();

const press = (el: Element) => act(() => {
  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
});

/** A text field driving a popover, the way search and autocomplete use it. */
function FieldHarness({ onOpenChange, anchorInside, open = true }: { onOpenChange: (open: boolean) => void; anchorInside: boolean; open?: boolean }) {
  const [field, setField] = useState<HTMLInputElement | null>(null);
  return (
    <>
      <input ref={setField} aria-label="Search" />
      <button>Elsewhere</button>
      {field && open && (
        <Popover open anchor={field} anchorInside={anchorInside} autoFocus="none" onOpenChange={onOpenChange} aria-label="Suggestions">
          <div>Suggestions</div>
        </Popover>
      )}
    </>
  );
}

describe("Popover options for fields that drive it", () => {
  it("autoFocus none leaves focus in the field", () => {
    render(<FieldHarness onOpenChange={() => {}} anchorInside open={false} />);
    const field = document.querySelector("input")!;
    act(() => field.focus());
    act(() => root.render(<FieldHarness onOpenChange={() => {}} anchorInside />));
    expect(document.activeElement).toBe(field);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("anchorInside: a press on the anchor doesn't dismiss; a press elsewhere does", () => {
    const onOpenChange = vi.fn();
    render(<FieldHarness onOpenChange={onOpenChange} anchorInside />);
    press(document.querySelector("input")!);
    expect(onOpenChange).not.toHaveBeenCalled();
    press([...document.querySelectorAll("button")].find((b) => b.textContent === "Elsewhere")!);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("without anchorInside, a press on the anchor still counts as outside (unchanged default)", () => {
    const onOpenChange = vi.fn();
    render(<FieldHarness onOpenChange={onOpenChange} anchorInside={false} />);
    press(document.querySelector("input")!);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
