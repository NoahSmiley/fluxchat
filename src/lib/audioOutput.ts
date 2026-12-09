/**
 * Where the webview's sound goes: on the output device chosen for voice (docs/ARCHITECTURE.md,
 * "Sound on the chosen device"). The native engine plays voice there itself; everything the
 * webview plays (screen share audio, interface sounds and chimes, intro and exit sounds, the
 * soundboard, room and lobby music, media in the chat) would otherwise go to the system default.
 *
 * The engine names devices by its own ids; the webview picks one by the id `enumerateDevices`
 * gives it, matched here by the device's name. The shared AudioContext takes it (`setSinkId`,
 * audioContext.ts), and so does every media element as it plays: elements outside the document
 * through `playsOnOutput`, those in it (chat media) as the document sees them start, and any
 * playing at a change. A device the webview can't see plays on the system default, as the
 * engine does with a chosen device that isn't connected.
 *
 * Chromium (WebView2) lists output devices with their names only to a page that holds the
 * microphone permission: the desktop shell grants it to the app's own pages on Windows
 * (src-tauri/src/output_devices.rs), without a capture ever starting. The macOS webview (WebKit)
 * lists none to a page that hasn't captured, and has no setSinkId on an AudioContext: there the
 * webview's sound stays on the system default.
 */
import { setContextSink } from "@/lib/audioContext.js";
import { dbg } from "@/lib/debug.js";

type SinkElement = HTMLMediaElement & { sinkId?: string; setSinkId?: (sinkId: string) => Promise<void> };
type OutputDevice = Pick<MediaDeviceInfo, "kind" | "deviceId" | "label">;

/** The webview's id for the device it plays on ("": the system default). */
let sinkId = "";
/** Orders calls to `followOutputDevice`: the latest wins whatever finishes first. */
let generation = 0;
/** Elements outside the document that are playing (those in it, the document lists). */
const playing = new Set<HTMLMediaElement>();

/** Chromium's stand-ins for whichever device is the default or the communications one. */
const STAND_INS = new Set(["", "default", "communications"]);
const fold = (s: string) => s.trim().toLowerCase();

/**
 * The webview's id for the output device the engine calls `name`, if the webview lists it: its
 * label is the name (WebView2, from the same Windows friendly name), or the name and a kind in
 * brackets (Chromium on macOS: "MacBook Pro Speakers (Built-in)").
 */
export function matchOutputDevice(name: string, devices: readonly OutputDevice[]): string | null {
  const want = fold(name);
  if (!want) return null;
  const outputs = devices.filter((d) => d.kind === "audiooutput" && !STAND_INS.has(d.deviceId) && d.label);
  const found = outputs.find((d) => fold(d.label) === want) ?? outputs.find((d) => fold(d.label).startsWith(`${want} (`));
  return found?.deviceId ?? null;
}

function route(element: HTMLMediaElement) {
  const el = element as SinkElement;
  if (typeof el.setSinkId !== "function" || el.sinkId === sinkId) return;
  el.setSinkId(sinkId).catch((e) => dbg("audio", "A media element kept its output device", e));
}

/**
 * `element` on the chosen output device, now and while it plays (call it before `play()`, for an
 * element outside the document: intro sounds, the soundboard, room music).
 */
export function playsOnOutput<T extends HTMLMediaElement>(element: T): T {
  route(element);
  if (!element.isConnected && !playing.has(element)) {
    playing.add(element);
    const done = () => {
      playing.delete(element);
      for (const type of ["pause", "ended", "emptied", "error"]) element.removeEventListener(type, done);
    };
    for (const type of ["pause", "ended", "emptied", "error"]) element.addEventListener(type, done);
  }
  return element;
}

/**
 * Plays the webview's sound on the output device the engine calls `name`, or on the system
 * default (`null`, or a device the webview doesn't list).
 */
export async function followOutputDevice(name: string | null): Promise<void> {
  const mine = ++generation;
  let id = "";
  if (name) {
    try {
      id = matchOutputDevice(name, await navigator.mediaDevices.enumerateDevices()) ?? "";
    } catch (e) {
      dbg("audio", "Listing output devices failed; sounds stay on the system default", e);
    }
    if (!id) dbg("audio", `The webview doesn't list "${name}"; sounds play on the system default`);
  }
  if (mine !== generation || id === sinkId) return;
  sinkId = id;
  setContextSink(id);
  document.querySelectorAll<HTMLMediaElement>("audio, video").forEach(route);
  playing.forEach(route);
}

/** Media in the document (chat attachments and embeds) plays on the chosen device from its start. */
export function routeDocumentMedia() {
  document.addEventListener("play", (e) => {
    if (e.target instanceof HTMLMediaElement) route(e.target);
  }, true);
}

/** Test seam: back to the system default, nothing playing. */
export function resetAudioOutput() {
  sinkId = "";
  generation = 0;
  playing.clear();
}
