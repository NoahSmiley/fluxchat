import { describe, it, expect, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { container, render, setupRender } from "@/test/render.js";

// The session check at launch never answers: the app stays on its loading screen.
vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getSession: vi.fn(() => new Promise(() => {})),
}));

import { App } from "@/App.js";

setupRender();

describe("App", () => {
  it("shows the titlebar, with the window buttons, while the session check runs", () => {
    render(<MemoryRouter><App /></MemoryRouter>);

    expect(container.querySelector(".ui-spinner")).not.toBeNull();
    expect(container.querySelector(".titlebar")).not.toBeNull();
    expect(container.querySelector(".titlebar .mac-window-controls, .titlebar .window-controls")).not.toBeNull();
  });
});
