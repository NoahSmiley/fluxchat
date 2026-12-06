import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { useAuthStore } from "@/stores/auth.js";
import { useCryptoStore } from "@/stores/crypto.js";
import { render, setupRender } from "@/test/render.js";
import { RecoveryKeyDialog } from "../RecoveryKeyDialog.js";

setupRender();

const DIGITS = "4830917265503918824177012639485510297346";
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === label)!;
const notes = () => [...document.querySelectorAll(".dm-keys-note")].map((n) => n.textContent);

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  useAuthStore.setState({ user: { id: "u-noah", email: "noah@example.com", username: "noah" } });
  useCryptoStore.setState({ recovery: { purpose: { kind: "setup" }, digits: DIGITS, busy: false, error: null, approval: null } });
});

describe("saving the recovery key to a file", () => {
  it("asks the shell to save it and says where it went", async () => {
    vi.mocked(invoke).mockResolvedValueOnce("/Users/noah/Documents/Flux recovery key.txt");
    render(<RecoveryKeyDialog />);
    await act(async () => button("Save to file").click());

    const [command, args] = vi.mocked(invoke).mock.calls[0] as [string, { contents: string }];
    expect(command).toBe("save_recovery_key");
    expect(args.contents).toContain("48309 17265 50391 88241 77012 63948 55102 97346");
    expect(args.contents).toContain("Account: noah");
    expect(notes()).toContain("Saved as /Users/noah/Documents/Flux recovery key.txt");
  });

  it("says nothing when the save dialog was cancelled", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(null);
    render(<RecoveryKeyDialog />);
    await act(async () => button("Save to file").click());
    expect(notes().some((n) => n?.startsWith("Saved"))).toBe(false);
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  it("says so when the file couldn't be written", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("Permission denied");
    render(<RecoveryKeyDialog />);
    await act(async () => button("Save to file").click());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("The file couldn't be saved. Copy the key instead.");
  });
});
