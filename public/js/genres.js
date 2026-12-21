// Genres for your albums, from MusicBrainz (musicbrainz.org), the free, open
// music encyclopedia. Spotify doesn't share genres with apps like DiscChanger.
//
// MusicBrainz asks every app to make at most one request per second, so the
// first look-up of a big library takes a few minutes. Results are kept in the
// browser and on your DiscChanger site, so each album is looked up once and
// your other devices get the genres without looking them up again.
//
// For each album:
//   1. Find it on MusicBrainz by title and artist (or by barcode) and take
//      the genres people there have given that album.
//   2. If the album has none, use the genres of its artist.

import { callSite } from "./lists.js";
import { store } from "./storage.js";

const MUSICBRAINZ = "https://musicbrainz.org/ws/2";
const SPACING_MS = 1100; // a little over one request per second
const GIVE_UP_AFTER_MS = 5 * 60 * 1000; // keep retrying one request this long before pausing
const INDEX_KEY = "albumGenres.v1"; // album ID → { g: [genres], src, t }
const ARTISTS_KEY = "mbArtistGenres.v1"; // artist name → { g, t }
const GENRE_LIST_KEY = "mbGenreList.v1";
const GENRE_LIST_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_NOTHING_AFTER_MS = 60 * 24 * 60 * 60 * 1000; // try albums with no genres again after 60 days
const MAX_GENRES_PER_ALBUM = 5;

export class MusicBrainzError extends Error {
  constructor(message) {
    super(message);
    this.name = "MusicBrainzError";
  }
}

// What's known so far, without asking anyone.
export function cachedGenreIndex() {
  return store.get(INDEX_KEY, {});
}

// Every genre in your library, biggest first: [{ genre, albumIds }].
export function genresInLibrary(albums, index) {
  const byGenre = new Map();
  for (const album of albums) {
    for (const genre of index[album.id]?.g ?? []) {
      if (!byGenre.has(genre)) byGenre.set(genre, []);
      byGenre.get(genre).push(album.id);
    }
  }
  return [...byGenre]
    .map(([genre, albumIds]) => ({ genre, albumIds }))
    .sort((a, b) => b.albumIds.length - a.albumIds.length || a.genre.localeCompare(b.genre));
}

// Finds genres for every album that doesn't have them yet. Calls
// onUpdate(index, { done, total }) every few albums, so the page can show
// genres as they come in, and onWaiting(true/false) while MusicBrainz is busy
// and DiscChanger is waiting to try again.
export async function findGenres(albums, onUpdate, onWaiting) {
  reportWaiting = onWaiting ?? null;
  try {
    return await findGenresNow(albums, onUpdate);
  } finally {
    reportWaiting?.(false);
    reportWaiting = null;
  }
}

async function findGenresNow(albums, onUpdate) {
  const index = cachedGenreIndex();

  // Pick up what your other devices already found.
  try {
    const { status, data } = await callSite("api/genres", "GET");
    if (status === 200) {
      for (const [id, entry] of Object.entries(data?.genres ?? {})) {
        if (!index[id] || (entry.t ?? 0) > (index[id].t ?? 0)) index[id] = entry;
      }
      store.set(INDEX_KEY, index);
    }
  } catch (error) {
    if (!error.unavailable) console.warn("Couldn’t load saved genres:", error);
  }

  const todo = albums.filter((album) => needsLookup(index[album.id]));
  onUpdate?.(index, { done: 0, total: todo.length });
  if (todo.length === 0) return index;

  const genreNames = await genreList().catch((error) => {
    if (error instanceof MusicBrainzError) throw error; // MusicBrainz is down: pause now
    return new Set();
  });
  const artists = store.get(ARTISTS_KEY, {});
  let unsaved = {};

  const save = async () => {
    store.set(INDEX_KEY, index);
    store.set(ARTISTS_KEY, artists);
    if (Object.keys(unsaved).length === 0) return;
    const entries = unsaved;
    unsaved = {};
    await callSite("api/genres", "PUT", { entries }).catch(() => {}); // the browser copy is enough to go on
  };

  try {
    for (let i = 0; i < todo.length; i++) {
      const album = todo[i];
      try {
        index[album.id] = await lookUpAlbum(album, genreNames, artists);
      } catch (error) {
        if (error instanceof MusicBrainzError) throw error; // MusicBrainz is down or busy: stop for now
        console.warn("Genre look-up failed for", album.name, error);
        index[album.id] = { g: [], src: "none", t: Date.now() };
      }
      unsaved[album.id] = index[album.id];
      if ((i + 1) % 10 === 0 || i === todo.length - 1) {
        await save();
        onUpdate?.(index, { done: i + 1, total: todo.length });
      }
    }
  } finally {
    await save();
  }
  return index;
}

function needsLookup(entry) {
  if (!entry) return true;
  return entry.src === "none" && Date.now() - (entry.t ?? 0) > RETRY_NOTHING_AFTER_MS;
}

// ---------------------------------------------------------------- one album

async function lookUpAlbum(album, genreNames, artists) {
  const title = cleanTitle(album.name);
  const artist = album.artists[0] ?? "";
  let groupId = null;
  let genres = [];

  // 1. By title and artist. Search results often carry the tags already.
  if (title) {
    const query = `releasegroup:"${quoted(title)}"` + (artist ? ` AND artist:"${quoted(artist)}"` : "");
    const data = await musicBrainz("/release-group/", { query, limit: 5 });
    const group = (data?.["release-groups"] ?? []).find(
      (item) => Number(item.score) >= 90 && sameTitle(item.title, title),
    );
    if (group) {
      groupId = group.id;
      if (genreNames.size) genres = pick(group.tags, genreNames);
    }
  }

  // 2. By barcode, when the title didn't find it.
  const barcodes = album.upc ? barcodeVariants(album.upc) : [];
  if (!groupId && barcodes.length) {
    const query = `barcode:(${barcodes.join(" OR ")})`;
    const data = await musicBrainz("/release/", { query, limit: 5 });
    const release = (data?.releases ?? []).find((item) => Number(item.score) >= 90 && item["release-group"]?.id);
    groupId = release?.["release-group"]?.id ?? null;
  }

  // The album's own genre list, when the search results didn't include it.
  if (groupId && genres.length === 0) {
    const group = await musicBrainz(`/release-group/${groupId}`, { inc: "genres" });
    genres = pick(group?.genres, genreNames, { trusted: true });
  }
  if (genres.length) return { g: genres, src: "album", t: Date.now() };

  // 3. The artist's genres.
  const fromArtist = await artistGenres(artist, genreNames, artists);
  return fromArtist.length ? { g: fromArtist, src: "artist", t: Date.now() } : { g: [], src: "none", t: Date.now() };
}

async function artistGenres(name, genreNames, artists) {
  const key = fold(name);
  if (!key || key === "various artists") return [];
  if (artists[key]) return artists[key].g;

  let genres = [];
  const data = await musicBrainz("/artist/", { query: `artist:"${quoted(name)}"`, limit: 3 });
  const match = (data?.artists ?? []).find((item) => Number(item.score) >= 95 && fold(item.name) === key);
  if (match) {
    if (genreNames.size) genres = pick(match.tags, genreNames);
    if (genres.length === 0) {
      const artist = await musicBrainz(`/artist/${match.id}`, { inc: "genres" });
      genres = pick(artist?.genres, genreNames, { trusted: true });
    }
  }
  artists[key] = { g: genres, t: Date.now() };
  return genres;
}

// Tags or genres → the top few genre names, most-voted first. Tags can be
// anything ("seen live", "favorites"), so they're kept only when they're on
// MusicBrainz's list of genres; `trusted` lists are genres already.
function pick(items, genreNames, { trusted = false } = {}) {
  return [...(items ?? [])]
    .filter((item) => item?.name && (trusted || genreNames.has(item.name.toLowerCase())))
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
    .slice(0, MAX_GENRES_PER_ALBUM)
    .map((item) => item.name.toLowerCase());
}

async function genreList() {
  const cached = store.get(GENRE_LIST_KEY);
  if (cached?.genres?.length && Date.now() - cached.fetchedAt < GENRE_LIST_MAX_AGE_MS) return new Set(cached.genres);
  const text = await musicBrainz("/genre/all", {}, { asText: true });
  const genres = (text ?? "")
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  if (genres.length) store.set(GENRE_LIST_KEY, { fetchedAt: Date.now(), genres });
  return new Set(genres);
}

// ---------------------------------------------------------------- talking to MusicBrainz

let nextRequestAt = 0;
let reportWaiting = null;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One request at a time, a little over a second apart. MusicBrainz is often
// overloaded and then answers "busy" (503), which a web page usually sees as
// a failed connection. Either way, wait a little longer each time and try
// again, as MusicBrainz asks; only after several minutes of no luck, pause.
async function musicBrainz(path, params = {}, { asText = false } = {}) {
  const url = new URL(MUSICBRAINZ + path);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  url.searchParams.set("fmt", asText ? "txt" : "json");

  let failures = 0;
  const startedAt = Date.now();
  for (;;) {
    const wait = nextRequestAt - Date.now();
    if (wait > 0) await sleep(wait);
    nextRequestAt = Date.now() + SPACING_MS;

    let response = null;
    try {
      response = await fetch(url);
    } catch {
      response = null; // a "busy" answer without the headers browsers need looks like this
    }

    if (response?.ok) {
      if (failures) reportWaiting?.(false);
      return asText ? response.text() : response.json();
    }
    if (response?.status === 404 || response?.status === 400) return null; // not there, or a search it can't run
    if (response && response.status !== 429 && response.status < 500) {
      throw new MusicBrainzError(`MusicBrainz returned an error (${response.status}).`);
    }

    failures++;
    reportWaiting?.(true);
    if (Date.now() - startedAt > GIVE_UP_AFTER_MS) {
      throw new MusicBrainzError("MusicBrainz has been too busy to answer for a few minutes.");
    }
    const retryAfter = Number(response?.headers.get("Retry-After")) * 1000 || 0;
    const backoff = Math.min(15_000, 2000 * 2 ** Math.min(failures - 1, 3)); // 2, 4, 8, then 15 seconds
    nextRequestAt = Date.now() + Math.min(60_000, Math.max(backoff, retryAfter));
  }
}

// ---------------------------------------------------------------- matching helpers

// "Abbey Road (Remastered 2019)" → "Abbey Road". Spotify often adds edition
// notes that MusicBrainz keeps elsewhere.
const EDITION_WORDS = /deluxe|remaster|edition|expanded|anniversary|bonus|version|reissue|mono|stereo|super/i;

export function cleanTitle(title) {
  let cleaned = String(title ?? "");
  cleaned = cleaned.replace(/\s*[([][^)\]]*[)\]]/g, (part) => (EDITION_WORDS.test(part) ? "" : part));
  cleaned = cleaned.replace(/\s+-\s+([^-]+)$/, (part, tail) => (EDITION_WORDS.test(tail) ? "" : part));
  return cleaned.trim() || String(title ?? "").trim();
}

export function sameTitle(a, b) {
  const x = simple(a);
  const y = simple(b);
  return Boolean(x && y) && (x === y || x.startsWith(y) || y.startsWith(x));
}

export function barcodeVariants(upc) {
  const digits = String(upc).replace(/\D/g, "").replace(/^0+/, "");
  if (digits.length < 6) return [];
  return [...new Set([digits, digits.padStart(12, "0"), digits.padStart(13, "0"), digits.padStart(14, "0")])];
}

// Text inside a quoted Lucene phrase: only quotes and backslashes need escaping.
function quoted(text) {
  return String(text).replace(/[\\"]/g, "\\$&");
}

function fold(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function simple(text) {
  return fold(text)
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "");
}
