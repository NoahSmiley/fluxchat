import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Search, Star } from "lucide-react";
import type { Gif, GifPage } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { useGifStore } from "@/stores/gifs.js";
import { Button, Input, Spinner } from "@/components/ui/index.js";
import { gifSrc } from "./media.js";
import "./gifs.css";

/** Two columns of 156px with an 8px gap fill the picker's 320px column. */
const COLUMN = 156;
const GAP = 8;
/** Typing settles for this long before it searches. */
const DEBOUNCE_MS = 300;
/** The next page is asked for this close to the end. */
const MORE_PX = 400;
const MAX_QUERY = 100;

/** A GIF's height in its column: its own shape, from the size the server sent before it loads. */
const heightOf = (gif: Gif) => Math.max(40, Math.round((COLUMN * gif.preview.height) / Math.max(1, gif.preview.width)));

/** Two columns, each GIF in the shorter one, in the order they came (so the provider's order reads left to right, top down). */
function columns(gifs: Gif[]): [Gif[], Gif[]] {
  const out: [Gif[], Gif[]] = [[], []];
  const heights = [0, 0];
  for (const gif of gifs) {
    const i = heights[1] < heights[0] ? 1 : 0;
    out[i].push(gif);
    heights[i] += heightOf(gif) + GAP;
  }
  return out;
}

function Tile({ gif, favorite, onPick, onFavorite }: {
  gif: Gif;
  favorite: boolean;
  onPick: (gif: Gif) => void;
  onFavorite: (gif: Gif) => void;
}) {
  const label = gif.title || "GIF";
  return (
    <div className="xp-gif" style={{ height: heightOf(gif) }}>
      <button type="button" className="xp-gif-pick" aria-label={label} onClick={() => onPick(gif)}>
        <img src={gifSrc(gif.preview)} alt="" width={COLUMN} height={heightOf(gif)} loading="lazy" decoding="async" draggable={false} />
      </button>
      <button
        type="button"
        className="xp-gif-star"
        aria-label={favorite ? `Remove ${label} from favorites` : `Add ${label} to favorites`}
        aria-pressed={favorite}
        onClick={() => onFavorite(gif)}
      >
        <Star />
      </button>
    </div>
  );
}

function Grid({ gifs, favorites, onPick, onFavorite }: {
  gifs: Gif[];
  favorites: Set<string>;
  onPick: (gif: Gif) => void;
  onFavorite: (gif: Gif) => void;
}) {
  const [left, right] = useMemo(() => columns(gifs), [gifs]);
  return (
    <div className="xp-gif-grid">
      {[left, right].map((column, i) => (
        <div key={i} className="xp-gif-column">
          {column.map((gif) => (
            <Tile key={gif.id} gif={gif} favorite={favorites.has(gif.id)} onPick={onPick} onFavorite={onFavorite} />
          ))}
        </div>
      ))}
    </div>
  );
}

interface Feed {
  /** What it is for: the search text, or "" for trending. */
  query: string;
  gifs: Gif[];
  next: number | null;
  /** Its first page is in. */
  loaded: boolean;
  loading: boolean;
  error: string | null;
}

const errorText = (e: unknown) => (e instanceof ApiError && e.status !== 404 ? e.message : "Couldn't load GIFs.");

/**
 * The picker's GIFs tab: "Search KLIPY" (the provider's name, which KLIPY requires), and below it
 * your favorites then trending, or a search's results, as two columns of the provider's preview
 * animations, more as you scroll. A star on a GIF keeps it as a favorite. Picking one sends it.
 * While GIFs are off only admins see the tab, and it says the server needs a key.
 */
export function GifTab({ onPick }: { onPick: (gif: Gif, query: string) => void }) {
  const status = useGifStore((s) => s.status);
  const favorites = useGifStore((s) => s.favorites);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [feed, setFeed] = useState<Feed>({ query: "", gifs: [], next: null, loaded: false, loading: false, error: null });
  const scrollRef = useRef<HTMLDivElement>(null);
  /** The feed being loaded; an answer for an older one is dropped. */
  const current = useRef("");
  const enabled = !!status?.enabled;

  useEffect(() => {
    if (enabled) useGifStore.getState().loadFavorites().catch(() => {});
  }, [enabled]);

  // Typing settles before it searches.
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim().slice(0, MAX_QUERY)), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const load = useCallback(async (forQuery: string, page: number) => {
    current.current = forQuery;
    setFeed((f) => ({
      ...(f.query === forQuery ? f : { gifs: [], next: null, loaded: false }),
      query: forQuery, loading: true, error: null,
    }));
    try {
      const answer: GifPage = forQuery ? await api.searchGifs(forQuery, page) : await api.getTrendingGifs(page);
      if (current.current !== forQuery) return;
      setFeed((f) => {
        // A GIF on two pages shows once.
        const seen = new Set(f.gifs.map((g) => g.id));
        const gifs = [...f.gifs, ...answer.gifs.filter((g) => !seen.has(g.id))];
        return { query: forQuery, gifs, next: answer.next, loaded: true, loading: false, error: null };
      });
    } catch (e) {
      if (current.current !== forQuery) return;
      setFeed((f) => ({ ...f, loading: false, error: errorText(e) }));
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    scrollRef.current?.scrollTo({ top: 0 });
    void load(query, 1);
  }, [enabled, query, load]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el || !feed.loaded || feed.loading || feed.error || !feed.next) return;
    if (el.scrollTop + el.clientHeight > el.scrollHeight - MORE_PX) void load(feed.query, feed.next);
  }

  const favoriteIds = useMemo(() => new Set(favorites?.ids ?? []), [favorites]);
  const pick = (gif: Gif) => onPick(gif, feed.query);
  const toggle = (gif: Gif) => {
    useGifStore.getState().toggleFavorite(gif).catch(() => {});
  };

  if (!enabled) {
    return (
      <div className="xp-gifs-off">
        <p className="xp-gifs-off-title">GIFs need a KLIPY key on the server.</p>
        <p className="xp-gifs-off-where">It goes in the server's environment as GIF_API_KEY, with GIF_PROVIDER=klipy.</p>
      </div>
    );
  }

  const searching = feed.query !== "";
  const first = feed.gifs.length === 0;
  let body;
  if (first && feed.error) {
    body = (
      <div className="xp-state">
        <span>{feed.error}</span>
        <Button size="sm" variant="secondary" onClick={() => void load(feed.query, 1)}>Retry</Button>
      </div>
    );
  } else if (first && !feed.loaded) {
    body = <div className="xp-state"><Spinner size={16} label="Loading GIFs" /></div>;
  } else if (first) {
    body = <p className="ep-empty xp-empty">{searching ? "No GIFs match" : "No GIFs right now"}</p>;
  } else {
    body = (
      <>
        {!searching && !!favorites?.gifs.length && (
          <section className="ep-section" aria-label="Favorites">
            <h3 className="ep-section-title">Favorites</h3>
            <Grid gifs={favorites.gifs} favorites={favoriteIds} onPick={pick} onFavorite={toggle} />
          </section>
        )}
        <section className="ep-section" aria-label={searching ? "Results" : "Trending"}>
          {!searching && <h3 className="ep-section-title">Trending</h3>}
          <Grid gifs={feed.gifs} favorites={favoriteIds} onPick={pick} onFavorite={toggle} />
        </section>
        {feed.loading && <div className="xp-more"><Spinner size={16} label="Loading more GIFs" /></div>}
        {feed.error && (
          <div className="xp-more">
            <span>{feed.error}</span>
            <Button size="sm" variant="ghost" onClick={() => feed.next && void load(feed.query, feed.next)}>Retry</Button>
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <div className="ep-search">
        <Input
          size="sm"
          icon={<Search />}
          // KLIPY asks for its name here.
          placeholder={`Search ${status?.provider ?? "GIFs"}`}
          aria-label={`Search ${status?.provider ?? "GIFs"}`}
          autoComplete="off"
          spellCheck={false}
          maxLength={MAX_QUERY}
          autoFocus
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <div ref={scrollRef} className="ep-scroll xp-gif-scroll" aria-label="GIFs" aria-busy={feed.loading} onScroll={onScroll}>
        {body}
      </div>
    </>
  );
}
