import { describe, it, expect, vi, beforeEach } from "vitest";
import type { DMChannel } from "@/types/shared.js";

vi.mock("../../lib/api/index.js", () => ({
  getDMChannels: vi.fn(),
  createDM: vi.fn(),
  getDMMessages: vi.fn(() => Promise.resolve({ items: [], hasMore: false, cursor: null })),
  getStoredToken: vi.fn(() => null),
}));
vi.mock("../../lib/ws.js", () => ({ gateway: { send: vi.fn(), on: vi.fn(), onConnect: vi.fn() } }));
vi.mock("../crypto.js", () => ({ useCryptoStore: { getState: () => ({ mode: "starting", dmsOpened: vi.fn() }), subscribe: vi.fn() } }));

import * as api from "@/lib/api/index.js";
import { useDMStore } from "@/stores/dm/store.js";

const mockedApi = vi.mocked(api);
const INITIAL = useDMStore.getState();

const dm = (id: string, otherUserId: string): DMChannel => ({
  id,
  otherUser: { id: otherUserId, username: otherUserId, image: null },
  createdAt: "2024-01-01",
});

const ids = () => useDMStore.getState().dmChannels.map((d) => d.id);

beforeEach(() => {
  vi.clearAllMocks();
  useDMStore.setState(INITIAL, true);
});

describe("DM channel list", () => {
  it("keeps a DM opened while the list was loading", async () => {
    // Clicking Message on a member card runs showDMs() and openDM() together.
    let finishLoading!: (channels: DMChannel[]) => void;
    mockedApi.getDMChannels.mockReturnValue(new Promise((resolve) => { finishLoading = resolve; }));
    mockedApi.createDM.mockResolvedValue(dm("dm-bob", "bob"));

    const store = useDMStore.getState();
    store.showDMs();
    await store.openDM("bob");
    finishLoading([dm("dm-carol", "carol")]);
    await vi.waitFor(() => expect(ids()).toContain("dm-carol"));

    expect(ids()).toEqual(["dm-carol", "dm-bob"]);
    expect(useDMStore.getState().activeDMChannelId).toBe("dm-bob");
  });

  it("otherwise replaces the list with the server's", async () => {
    useDMStore.setState({ dmChannels: [dm("dm-old", "old")] });
    mockedApi.getDMChannels.mockResolvedValue([dm("dm-new", "new")]);

    await useDMStore.getState().loadDMChannels();
    expect(ids()).toEqual(["dm-new"]);
  });

  it("opens an existing DM without creating another", async () => {
    useDMStore.setState({ dmChannels: [dm("dm-bob", "bob")] });

    await useDMStore.getState().openDM("bob");
    expect(mockedApi.createDM).not.toHaveBeenCalled();
    expect(useDMStore.getState().activeDMChannelId).toBe("dm-bob");
  });
});
