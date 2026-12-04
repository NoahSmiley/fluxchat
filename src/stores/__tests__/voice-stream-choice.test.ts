import { describe, it, expect, vi } from "vitest";
import {
  chooseStreamCodec, codecName, formatDecodeAttribute, parseDecodeAttribute, viewerDecoders, DECODE_ATTRIBUTE,
} from "@/stores/voice/codec-choice.js";
import { decodableStreamCodecs, type DecodeEnvironment } from "@/stores/voice/decode-caps.js";
import {
  DEFAULT_CHOICE, encoderFpsAt, frameRateOptions, loadGoLiveChoice, presetFor, resolutionOptions, resolveChoice,
  saveGoLiveChoice, startingMbps, streamSize,
} from "@/stores/voice/go-live.js";
import type { NativeStreamCaps, NativeStreamTarget } from "@/stores/voice/native.js";
import { isStreamIdentity, memberOf, screenKeyIdentities, streamIdentity } from "@/stores/voice/stream-identity.js";
import { applyViewQuality, hasLayers, loadViewQuality, saveViewQuality } from "@/components/voice/viewQuality.js";

describe("screen room identities", () => {
  it("maps the native stream and pop-out identities back to their member", () => {
    expect(streamIdentity("u-1")).toBe("u-1-stream");
    expect(memberOf("u-1-stream")).toBe("u-1");
    expect(memberOf("u-1-viewer")).toBe("u-1");
    expect(memberOf("u-1")).toBe("u-1");
    // A bare suffix is an identity of its own, not an empty member.
    expect(memberOf("-stream")).toBe("-stream");
  });

  it("tells native stream publishers apart", () => {
    expect(isStreamIdentity("u-1-stream")).toBe(true);
    expect(isStreamIdentity("u-1")).toBe(false);
    expect(isStreamIdentity("u-1-viewer")).toBe(false);
  });

  it("gives a member's screen key both of their publishing identities", () => {
    expect(screenKeyIdentities("bob")).toEqual(["bob", "bob-stream"]);
  });
});

describe("codec choice", () => {
  const all = ["av1", "hevc", "h264"] as const;

  it("sends the best codec this computer encodes when every viewer decodes it", () => {
    expect(chooseStreamCodec(["hevc", "h264"], [["hevc", "h264"], ["av1", "hevc", "h264"]])).toBe("hevc");
    expect(chooseStreamCodec([...all], [["av1", "hevc", "h264"]])).toBe("hevc");
  });

  it("never sends AV1: the server can't find keyframes in an encrypted AV1 stream", () => {
    expect(chooseStreamCodec(["av1", "h264"], [["av1", "h264"]])).toBe("h264");
    expect(chooseStreamCodec(["av1"], [])).toBe("h264");
  });

  it("drops to what the least capable viewer decodes", () => {
    expect(chooseStreamCodec(["hevc", "h264"], [["hevc", "h264"], ["h264"]])).toBe("h264");
    expect(chooseStreamCodec([...all], [["av1", "h264"], ["av1", "hevc", "h264"]])).toBe("h264");
    expect(chooseStreamCodec([...all], [["av1", "h264"], ["hevc", "h264"]])).toBe("h264");
  });

  it("never sends a viewer who hasn't said what it decodes anything but H.264", () => {
    expect(chooseStreamCodec(["hevc", "h264"], [["hevc", "h264"], null])).toBe("h264");
  });

  it("uses the best encoder with nobody watching, and H.264 when nothing else fits", () => {
    expect(chooseStreamCodec(["hevc", "h264"], [])).toBe("hevc");
    expect(chooseStreamCodec([], [["hevc"]])).toBe("h264");
  });

  it("reads and writes the decode attribute best first, ignoring what it doesn't know", () => {
    expect(formatDecodeAttribute(["h264", "hevc"])).toBe("hevc,h264");
    expect(parseDecodeAttribute("h264, HEVC,vp9")).toEqual(["hevc", "h264"]);
    expect(parseDecodeAttribute("")).toEqual([]);
    expect(parseDecodeAttribute(undefined)).toBeNull();
  });

  it("counts everyone in the screen room but native stream publishers as viewers", () => {
    const remotes: { identity: string; attributes?: Record<string, string> }[] = [
      { identity: "bob", attributes: { [DECODE_ATTRIBUTE]: "hevc,h264" } },
      { identity: "bob-stream", attributes: {} },
      { identity: "carol" },
      { identity: "me-viewer", attributes: { [DECODE_ATTRIBUTE]: "h264" } },
    ];
    expect(viewerDecoders(remotes)).toEqual([["hevc", "h264"], null, ["h264"]]);
  });

  it("names codecs as people read them", () => {
    expect(codecName("hevc")).toBe("HEVC");
    expect(codecName("h264")).toBe("H.264");
    expect(codecName("AV1")).toBe("AV1");
    expect(codecName("vp8")).toBe("vp8");
  });
});

describe("what this webview decodes in hardware", () => {
  function env(offered: string[], efficient: Record<string, boolean>): DecodeEnvironment & { asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      receiveMimeTypes: () => offered,
      decodingInfo: async (contentType) => {
        asked.push(contentType);
        const key = Object.keys(efficient).find((k) => contentType.startsWith(k));
        return { supported: key !== undefined, powerEfficient: key !== undefined && efficient[key] };
      },
    };
  }

  it("a Mac's WKWebView: HEVC in hardware, AV1 in software, so HEVC and H.264", async () => {
    // As measured on macOS 26.4 in a WKWebView (decode-caps.ts).
    const mac = env(["video/h264", "video/h265", "video/vp8", "video/vp9", "video/av1"], { "video/H265": true, "video/AV1": false });
    expect(await decodableStreamCodecs(mac)).toEqual(["hevc", "h264"]);
  });

  it("Chromium without HEVC, with and without a hardware AV1 decoder", async () => {
    expect(await decodableStreamCodecs(env(["video/h264", "video/av1", "video/vp9"], { "video/AV1": false }))).toEqual(["h264"]);
    expect(await decodableStreamCodecs(env(["video/h264", "video/av1"], { "video/AV1": true }))).toEqual(["av1", "h264"]);
  });

  it("doesn't trust a codec WebRTC won't receive, whatever the media stack says", async () => {
    const e = env(["video/h264"], { "video/H265": true });
    expect(await decodableStreamCodecs(e)).toEqual(["h264"]);
    expect(e.asked).toEqual([]);
  });

  it("falls back to H.264 when the media stack can't be asked", async () => {
    const failing: DecodeEnvironment = {
      receiveMimeTypes: () => ["video/h264", "video/h265"],
      decodingInfo: () => Promise.reject(new TypeError("type webrtc unsupported")),
    };
    expect(await decodableStreamCodecs(failing)).toEqual(["h264"]);
    expect(await decodableStreamCodecs({ receiveMimeTypes: () => null, decodingInfo: failing.decodingInfo })).toEqual(["h264"]);
  });
});

describe("Go Live choices", () => {
  const display = (w: number, h: number, hz: number): NativeStreamTarget =>
    ({ id: `display:${w}`, kind: "display", name: "Built-in Display", appName: null, width: w, height: h, refreshHz: hz });
  const macBook = display(3456, 2234, 120);
  const office = display(1920, 1080, 60);
  const window: NativeStreamTarget = { id: "window:9", kind: "window", name: "main.rs", appName: "Zed", width: 1600, height: 1000, refreshHz: 120 };
  // An M4 Pro, roughly: both encoders take 4K at well over 120 fps.
  const caps: NativeStreamCaps[] = [
    { codec: "hevc", maxWidth: 4096, maxHeight: 2304, maxFps: 240, name: "Apple HEVC (HW)" },
    { codec: "h264", maxWidth: 4096, maxHeight: 2304, maxFps: 200, name: "Apple H.264 (HW)" },
  ];

  it("fits each resolution inside its box, keeping the aspect ratio", () => {
    expect(streamSize(macBook, "1440p")).toEqual({ width: 2228, height: 1440 });
    expect(streamSize(macBook, "1080p")).toEqual({ width: 1670, height: 1080 });
    // Source: the display's own size, down to 4K worth of pixels.
    expect(streamSize(macBook, "source")).toEqual({ width: 3456, height: 2234 });
    expect(streamSize(display(5120, 2880, 60), "source")).toEqual({ width: 3840, height: 2160 });
  });

  it("offers the smallest box a target fits inside, and leaves out the larger ones", () => {
    // A 1080p display streams at 1080p, its full size; 1440p would give the same.
    const options = resolutionOptions(office, caps);
    expect(options.map((o) => [o.value, o.unavailable === null])).toEqual([
      ["source", true], ["1440p", false], ["1080p", true], ["720p", true],
    ]);
    expect(options.find((o) => o.value === "1080p")?.size).toEqual({ width: 1920, height: 1080 });
    // A 1600x1000 window fits 1080p, at its own size; 720p makes it smaller.
    expect(resolutionOptions(window, caps).filter((o) => !o.unavailable).map((o) => o.value)).toEqual(["source", "1080p", "720p"]);
    // A maximized window on a 1080p display (taskbar showing): 1080p is its full size.
    const maximized: NativeStreamTarget = { ...window, id: "window:10", width: 1920, height: 1032 };
    expect(streamSize(maximized, "1080p")).toEqual({ width: 1920, height: 1032 });
    expect(resolutionOptions(maximized, caps).find((o) => o.value === "1080p")?.unavailable).toBeNull();
  });

  it("leaves out a size larger than the encoders take", () => {
    const small: NativeStreamCaps[] = [{ codec: "h264", maxWidth: 1920, maxHeight: 1080, maxFps: 120, name: "x" }];
    expect(resolutionOptions(macBook, small).filter((o) => !o.unavailable).map((o) => o.value)).toEqual(["1080p", "720p"]);
  });

  it("offers frame rates up to the display's refresh and the encoders' speed", () => {
    expect(frameRateOptions(macBook, "1440p", caps)).toEqual([60, 120]);
    expect(frameRateOptions(office, "1080p", caps)).toEqual([60]);
    expect(frameRateOptions(macBook, "720p", caps)).toEqual([60]);
    // Source runs at the display's rate.
    expect(frameRateOptions(macBook, "source", caps)).toEqual([120]);
    const slow: NativeStreamCaps[] = [{ codec: "h264", maxWidth: 3840, maxHeight: 2160, maxFps: 40, name: "x" }];
    expect(encoderFpsAt(slow, { width: 2560, height: 1440 })).toBeCloseTo(90);
    expect(frameRateOptions(macBook, "1440p", slow)).toEqual([60]);
  });

  it("maps choices to the engine's presets and starting bitrates", () => {
    expect(presetFor("1440p", 120)).toBe("1440p120");
    expect(presetFor("1080p", 60)).toBe("1080p60");
    expect(presetFor("720p", 120)).toBe("720p60");
    expect(presetFor("source", 120)).toBe("source");
    expect(startingMbps("1440p", 60, { width: 2560, height: 1440 })).toBe(20);
    expect(startingMbps("source", 60, { width: 2560, height: 1440 })).toBeCloseTo(20);
    expect(startingMbps("source", 120, { width: 3456, height: 2234 })).toBeLessThanOrEqual(50);
  });

  it("makes a remembered choice fit what is on screen now", () => {
    const targets = [macBook, office, window];
    // A target that is gone: the first of its tab, keeping the rest.
    expect(resolveChoice({ ...DEFAULT_CHOICE, targetId: "display:gone", fps: 120, resolution: "1440p" }, targets, caps))
      .toMatchObject({ tab: "display", targetId: macBook.id, resolution: "1440p", fps: 120 });
    // The office display can't do 1440p or 120 fps: the next size down that works, at 60, which
    // is its full size.
    expect(resolveChoice({ ...DEFAULT_CHOICE, targetId: office.id, resolution: "1440p", fps: 120 }, targets, caps))
      .toMatchObject({ targetId: office.id, resolution: "1080p", fps: 60 });
    // The default (1080p) stays 1080p there, not 720p.
    expect(resolveChoice({ ...DEFAULT_CHOICE, targetId: office.id }, targets, caps)).toMatchObject({ resolution: "1080p" });
    // A window keeps its tab.
    expect(resolveChoice({ ...DEFAULT_CHOICE, targetId: window.id }, targets, caps)).toMatchObject({ tab: "window", targetId: window.id });
  });

  it("remembers the last choice, and ignores what it can't read", () => {
    saveGoLiveChoice({ tab: "window", targetId: "window:9", resolution: "1440p", fps: 120, mode: "detail", audio: false });
    expect(loadGoLiveChoice()).toEqual({ tab: "window", targetId: "window:9", resolution: "1440p", fps: 120, mode: "detail", audio: false });
    localStorage.setItem("flux-go-live", "{not json");
    expect(loadGoLiveChoice()).toEqual(DEFAULT_CHOICE);
    localStorage.setItem("flux-go-live", JSON.stringify({ resolution: "8k", mode: "fast", tab: "tv" }));
    expect(loadGoLiveChoice()).toMatchObject({ resolution: "1080p", mode: "motion", tab: "display", audio: true });
  });
});

describe("viewer quality", () => {
  const publication = () => ({ setVideoQuality: vi.fn(), setVideoDimensions: vi.fn() });

  it("lets the server pick by bandwidth under the size the stream is shown at (Auto)", () => {
    const p = publication();
    applyViewQuality(p, "auto", "full", { width: 2400, height: 1350 });
    expect(p.setVideoDimensions).toHaveBeenCalledWith({ width: 2400, height: 1350 });
    expect(p.setVideoQuality).not.toHaveBeenCalled();
  });

  it("asks for the top layer for Source, and caps 1080p and 720p", () => {
    const source = publication();
    applyViewQuality(source, "source", "full", { width: 800, height: 450 });
    expect(source.setVideoQuality).toHaveBeenCalledWith(2);
    const capped = publication();
    applyViewQuality(capped, "720p", "full", null);
    expect(capped.setVideoDimensions).toHaveBeenCalledWith({ width: 1280, height: 720 });
  });

  it("keeps thumbnails small whatever was picked", () => {
    const p = publication();
    applyViewQuality(p, "source", "preview", null);
    expect(p.setVideoDimensions).toHaveBeenCalledWith({ width: 640, height: 360 });
  });

  it("offers a choice only when the stream has layers", () => {
    expect(hasLayers({ simulcasted: false, trackInfo: undefined })).toBe(false);
    expect(hasLayers({ simulcasted: true, trackInfo: undefined })).toBe(true);
  });

  it("is remembered per sharer", () => {
    saveViewQuality("bob", "720p");
    expect(loadViewQuality("bob")).toBe("720p");
    expect(loadViewQuality("carol")).toBe("auto");
    saveViewQuality("bob", "auto");
    expect(loadViewQuality("bob")).toBe("auto");
  });
});
