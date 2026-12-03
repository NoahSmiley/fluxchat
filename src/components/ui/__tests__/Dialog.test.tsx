import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dialog } from "@/components/ui/Dialog.js";
import { ContextMenu } from "@/components/ui/Menu.js";

let root: Root;
let container: HTMLDivElement;

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root.render(node));
}

const key = (k: string, init: KeyboardEventInit = {}) => act(() => {
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, ...init }));
});
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;

/** A page with an opener button and a dialog it controls. */
function Harness({ onClose, withMenu = false }: { onClose?: () => void; withMenu?: boolean }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState<string | null>(null);
  return (
    <>
      <button onClick={() => { setOpen(true); setName("general"); }}>Open</button>
      <Dialog
        open={open}
        onClose={() => { onClose?.(); setOpen(false); setName(null); }}
        title="Delete channel"
        description={name ? `Delete #${name}?` : "gone"}
        footer={<><button>Cancel</button><button>Delete</button></>}
      >
        <input aria-label="Confirm" />
        {withMenu && <ContextMenu x={0} y={0} items={[{ label: "Copy" }]} onClose={() => {}} />}
      </Dialog>
    </>
  );
}

describe("Dialog", () => {
  it("is named by its title, focuses the first control, and closes on Escape with focus handed back", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const opener = button("Open");
    act(() => opener.focus());
    act(() => opener.click());

    const el = dialog()!;
    expect(el.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(el.getAttribute("aria-labelledby")!)?.textContent).toBe("Delete channel");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Confirm");

    key("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("keeps Tab inside the dialog", () => {
    render(<Harness />);
    act(() => button("Open").click());
    act(() => button("Delete").focus());

    key("Tab");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
    key("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(button("Delete"));
  });

  it("closes on a press that starts and ends on the scrim, not on one dragged out of the sheet", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    act(() => button("Open").click());
    const scrim = document.querySelector(".ui-dialog-scrim")!;

    act(() => {
      dialog()!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      scrim.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      scrim.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      scrim.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("lets a menu inside take Escape first", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} withMenu />);
    act(() => button("Open").click());
    const menuLayer = document.querySelector(".ui-menu")!.closest(".ui-layer")!;
    const dialogLayer = dialog()!.closest(".ui-layer")!;
    expect(dialogLayer.contains(menuLayer)).toBe(true);

    key("Escape");
    expect(onClose).not.toHaveBeenCalled();
  });
});
