// Players built from a DM's links on this computer (players.ts): the link shapes each site uses, and
// the same embed addresses the server builds for channels (crates/server/src/embeds/providers/).
import { describe, expect, it } from "vitest";
import { layoutEmbed } from "../layout.js";
import { playerEmbed } from "../players.js";

const src = (link: string) => playerEmbed(link)?.player?.src ?? null;
const YT = "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0";

describe("players built from a link", () => {
  it("YouTube: watch pages (www, m., music.), youtu.be, Shorts, live and embed links, with the start time", () => {
    expect(src("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe(YT);
    expect(src("https://youtube.com/watch?feature=share&v=dQw4w9WgXcQ&t=1m30s")).toBe(`${YT}&start=90`);
    expect(src("https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=42")).toBe(`${YT}&start=42`);
    expect(src("https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVMdQw4w9WgXcQ")).toBe(YT);
    expect(src("https://youtu.be/dQw4w9WgXcQ?t=1h2m3s")).toBe(`${YT}&start=3723`);
    expect(src("https://youtu.be/dQw4w9WgXcQ?si=abc&t=0")).toBe(YT);
    expect(src("https://www.youtube.com/shorts/dQw4w9WgXcQ")).toBe(YT);
    expect(src("https://www.youtube.com/live/dQw4w9WgXcQ?si=abc")).toBe(YT);
    expect(src("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?start=7")).toBe(`${YT}&start=7`);
    expect(playerEmbed("https://youtu.be/dQw4w9WgXcQ")).toEqual({
      url: "https://youtu.be/dQw4w9WgXcQ",
      kind: "video",
      provider: { name: "YouTube", url: "https://www.youtube.com" },
      player: { kind: "youtube", src: YT, width: 1280, height: 720 },
    });
    for (const other of [
      "https://www.youtube.com/@RickAstleyYT",
      "https://www.youtube.com/watch?v=short",
      "https://www.youtube.com/watch?v=dQw4w9WgXc%22",
      "https://www.youtube.com/playlist?list=PL123",
      "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
    ]) expect(src(other)).toBeNull();
  });

  it("Vimeo: videos, unlisted ones with their hash, channels and the player's own links", () => {
    const player = "https://player.vimeo.com/video/76979871?autoplay=1&dnt=1";
    expect(src("https://vimeo.com/76979871")).toBe(player);
    expect(src("https://vimeo.com/76979871?share=copy")).toBe(player);
    expect(src("https://vimeo.com/channels/staffpicks/76979871")).toBe(player);
    expect(src("https://player.vimeo.com/video/76979871")).toBe(player);
    expect(src("https://vimeo.com/76979871/a1b2c3d4e5")).toBe(`${player}&h=a1b2c3d4e5`);
    expect(src("https://player.vimeo.com/video/76979871?h=a1b2c3d4e5")).toBe(`${player}&h=a1b2c3d4e5`);
    for (const other of ["https://vimeo.com/staff", "https://vimeo.com/channels/staffpicks", "https://player.vimeo.com/76979871"]) {
      expect(src(other)).toBeNull();
    }
  });

  it("SoundCloud: tracks and sets, on the clean track address", () => {
    expect(src("https://soundcloud.com/artist/track-name?si=tracking")).toBe(
      "https://w.soundcloud.com/player/?url=https%3A%2F%2Fsoundcloud.com%2Fartist%2Ftrack-name&auto_play=true&visual=false&show_comments=false&hide_related=true",
    );
    expect(src("https://m.soundcloud.com/artist/sets/summer")).toBe(
      "https://w.soundcloud.com/player/?url=https%3A%2F%2Fsoundcloud.com%2Fartist%2Fsets%2Fsummer&auto_play=true&visual=false&show_comments=false&hide_related=true",
    );
    expect(playerEmbed("https://www.soundcloud.com/artist/track-name")?.player).toMatchObject({ kind: "soundcloud", width: 456, height: 166 });
    for (const other of ["https://soundcloud.com/discover/sets", "https://soundcloud.com/artist", "https://on.soundcloud.com/AbCdE"]) {
      expect(src(other)).toBeNull();
    }
  });

  it("Spotify: tracks, albums, playlists, episodes and shows, compact for one track or episode", () => {
    const player = (link: string) => playerEmbed(link)?.player;
    expect(player("https://open.spotify.com/intl-de/track/4cOdK2wGLETKBW3PvgPWqT?si=x")).toEqual({
      kind: "spotify", src: "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT?utm_source=generator&theme=0", width: 456, height: 80,
    });
    expect(player("https://open.spotify.com/episode/512ojhOuo1ktJprKbVcKyQ")?.height).toBe(80);
    for (const list of ["album/4aawyAB9vmqN3uQ7FjRGTy", "playlist/37i9dQZF1DXcBWIGoYBM5M", "show/2MAi0BvDc6GTFvKFPXnkCL"]) {
      expect(player(`https://open.spotify.com/${list}`)).toMatchObject({
        src: `https://open.spotify.com/embed/${list}?utm_source=generator&theme=0`, height: 352,
      });
    }
    for (const other of [
      "https://open.spotify.com/user/someone",
      "https://open.spotify.com/track/short",
      "https://spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
    ]) expect(src(other)).toBeNull();
  });

  it("nothing for any other link", () => {
    for (const other of ["https://docs.example/d/1xYz-our-lawyer-notes?usp=sharing", "https://example.com/watch?v=dQw4w9WgXcQ", "not a link"]) {
      expect(playerEmbed(other)).toBeNull();
    }
  });

  it("each is a card with its player, which the layout's own check of player addresses lets through", () => {
    const styles = [
      "https://youtu.be/dQw4w9WgXcQ",
      "https://vimeo.com/76979871/a1b2c3d4e5",
      "https://soundcloud.com/artist/track-name",
      "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
    ].map((link) => {
      const layout = layoutEmbed(playerEmbed(link)!);
      return layout?.kind === "card" ? [layout.player?.player.kind, layout.player?.style] : null;
    });
    expect(styles).toEqual([["youtube", "frame"], ["vimeo", "frame"], ["soundcloud", "strip"], ["spotify", "strip"]]);
  });
});
