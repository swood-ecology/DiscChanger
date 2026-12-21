// Genres for your albums, from MusicBrainz (musicbrainz.org), the free, open
// music encyclopedia. Spotify doesn't share genres with apps like DiscChanger.
//
// An album's genres are:
//   - its artist's top genres (most artists on MusicBrainz have some), plus
//   - the album's own genres, where MusicBrainz has them ("christmas music"),
//   - plus the broad genre of each style ("indie rock" also counts as "rock").
//
// The look-up runs in two passes: artists first, so nearly every album has a
// genre within a few minutes, then each album's own genres.
//
// MusicBrainz asks every app to make at most one request per second, and is
// often too busy to answer. DiscChanger keeps to that pace, waits and tries
// again when it's busy, and saves results in the browser and on your
// DiscChanger site, so nothing is looked up twice and your other devices get
// the genres straight away.

import { callSite } from "./lists.js";
import { store } from "./storage.js";

const MUSICBRAINZ = "https://musicbrainz.org/ws/2";
const SPACING_MS = 1100; // a little over one request per second
const GIVE_UP_AFTER_MS = 5 * 60 * 1000; // keep retrying one request this long before pausing
const CACHE_KEY = "genres.v2"; // { albums: { id: { g, t } }, artists: { name: { g, t } } }
const GENRE_LIST_KEY = "mbGenreList.v1";
const GENRE_LIST_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_NOTHING_AFTER_MS = 60 * 24 * 60 * 60 * 1000; // look again after 60 days if nothing was found
const ALBUM_GENRES = 5; // an album's own genres to keep
const ARTIST_GENRES = 3; // an artist's genres to keep

// Main genres that styles roll up into: "indie rock" → "rock", "synth-pop" → "pop".
const BROAD_GENRES = [
  "rock", "pop", "jazz", "folk", "soul", "blues", "country", "hip hop", "electronic",
  "metal", "punk", "classical", "r&b", "reggae", "funk", "gospel",
];

export class MusicBrainzError extends Error {
  constructor(message) {
    super(message);
    this.name = "MusicBrainzError";
  }
}

// What's known so far, without asking anyone.
export function cachedGenres() {
  const cached = store.get(CACHE_KEY);
  return { albums: cached?.albums ?? {}, artists: cached?.artists ?? {} };
}

// The genres of one album.
export function albumGenres(album, known) {
  const own = known.albums[album.id]?.g ?? [];
  const fromArtist = known.artists[artistKey(album.artists[0])]?.g ?? [];
  const genres = new Set([...own, ...fromArtist]);
  for (const genre of [...genres]) {
    for (const broad of BROAD_GENRES) {
      if (genre !== broad && (genre.endsWith(` ${broad}`) || genre.endsWith(`-${broad}`))) genres.add(broad);
    }
  }
  return [...genres];
}

// Every genre in your library, biggest first: [{ genre, albumIds }].
export function genresInLibrary(albums, known) {
  const byGenre = new Map();
  for (const album of albums) {
    for (const genre of albumGenres(album, known)) {
      if (!byGenre.has(genre)) byGenre.set(genre, []);
      byGenre.get(genre).push(album.id);
    }
  }
  return [...byGenre]
    .map(([genre, albumIds]) => ({ genre, albumIds }))
    .sort((a, b) => b.albumIds.length - a.albumIds.length || a.genre.localeCompare(b.genre));
}

// Looks up whatever isn't known yet. Calls onUpdate(known, progress) every
// few look-ups, where progress is { step: "artists" | "albums", done, total },
// and onWaiting(true/false) while MusicBrainz is busy.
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
  store.remove("albumGenres.v1"); // left by v2.1–v2.3, which looked up albums only
  store.remove("mbArtistGenres.v1");
  const known = cachedGenres();

  // Pick up what your other devices already found.
  try {
    const { status, data } = await callSite("api/genres", "GET");
    if (status === 200) {
      mergeNewer(known.albums, data?.albums);
      mergeNewer(known.artists, data?.artists);
      store.set(CACHE_KEY, known);
    }
  } catch (error) {
    if (!error.unavailable) console.warn("Couldn’t load saved genres:", error);
  }

  const artistNames = [...new Map(albums.map((album) => [artistKey(album.artists[0]), album.artists[0]])).entries()]
    .filter(([key, name]) => key && name && needsLookup(known.artists[key]));
  const albumsToDo = albums.filter((album) => needsLookup(known.albums[album.id]));
  onUpdate?.(known, null);
  if (artistNames.length === 0 && albumsToDo.length === 0) return known;

  const genreNames = await genreList().catch((error) => {
    if (error instanceof MusicBrainzError) throw error; // MusicBrainz is down: pause now
    return new Set();
  });

  let unsaved = { albums: {}, artists: {} };
  const save = async () => {
    store.set(CACHE_KEY, known);
    if (Object.keys(unsaved.albums).length + Object.keys(unsaved.artists).length === 0) return;
    const entries = unsaved;
    unsaved = { albums: {}, artists: {} };
    await callSite("api/genres", "PUT", entries).catch(() => {}); // the browser copy is enough to go on
  };

  try {
    // Pass 1: artists.
    if (artistNames.length) onUpdate?.(known, { step: "artists", done: 0, total: artistNames.length });
    for (let i = 0; i < artistNames.length; i++) {
      const [key, name] = artistNames[i];
      known.artists[key] = await safely(() => lookUpArtist(name, genreNames), name);
      unsaved.artists[key] = known.artists[key];
      if ((i + 1) % 10 === 0 || i === artistNames.length - 1) {
        await save();
        onUpdate?.(known, { step: "artists", done: i + 1, total: artistNames.length });
      }
    }
    // Pass 2: each album's own genres.
    if (albumsToDo.length) onUpdate?.(known, { step: "albums", done: 0, total: albumsToDo.length });
    for (let i = 0; i < albumsToDo.length; i++) {
      const album = albumsToDo[i];
      known.albums[album.id] = await safely(() => lookUpAlbum(album, genreNames), album.name);
      unsaved.albums[album.id] = known.albums[album.id];
      if ((i + 1) % 10 === 0 || i === albumsToDo.length - 1) {
        await save();
        onUpdate?.(known, { step: "albums", done: i + 1, total: albumsToDo.length });
      }
    }
  } finally {
    await save();
  }
  return known;
}

// A look-up that goes wrong in an unexpected way counts as "nothing found";
// only MusicBrainz being unreachable stops the whole run.
async function safely(lookUp, label) {
  try {
    return { g: await lookUp(), t: Date.now() };
  } catch (error) {
    if (error instanceof MusicBrainzError) throw error;
    console.warn("Genre look-up failed for", label, error);
    return { g: [], t: Date.now() };
  }
}

function needsLookup(entry) {
  if (!entry) return true;
  return (entry.g ?? []).length === 0 && Date.now() - (entry.t ?? 0) > RETRY_NOTHING_AFTER_MS;
}

function mergeNewer(target, incoming) {
  for (const [key, entry] of Object.entries(incoming ?? {})) {
    if (!target[key] || (entry?.t ?? 0) > (target[key].t ?? 0)) target[key] = entry;
  }
}

// ---------------------------------------------------------------- look-ups

async function lookUpArtist(name, genreNames) {
  const key = artistKey(name);
  if (key === "various artists") return [];
  const data = await musicBrainz("/artist/", { query: `artist:"${quoted(name)}"`, limit: 3 });
  const match = (data?.artists ?? []).find((item) => Number(item.score) >= 90 && artistKey(item.name) === key);
  if (!match) return [];
  // Search results carry the tags; keep the ones that are genres.
  if (genreNames.size) return pick(match.tags, genreNames, ARTIST_GENRES);
  const artist = await musicBrainz(`/artist/${match.id}`, { inc: "genres" });
  return pick(artist?.genres, null, ARTIST_GENRES);
}

async function lookUpAlbum(album, genreNames) {
  const title = cleanTitle(album.name);
  const artist = album.artists[0] ?? "";

  // By title and artist. Search results carry the album's tags.
  if (title) {
    const query = `releasegroup:"${quoted(title)}"` + (artist ? ` AND artist:"${quoted(artist)}"` : "");
    const data = await musicBrainz("/release-group/", { query, limit: 5 });
    const group = (data?.["release-groups"] ?? []).find(
      (item) => Number(item.score) >= 90 && sameTitle(item.title, title),
    );
    if (group) {
      if (genreNames.size) return pick(group.tags, genreNames, ALBUM_GENRES);
      const full = await musicBrainz(`/release-group/${group.id}`, { inc: "genres" });
      return pick(full?.genres, null, ALBUM_GENRES);
    }
  }

  // By barcode, when the title didn't find it.
  const barcodes = album.upc ? barcodeVariants(album.upc) : [];
  if (barcodes.length) {
    const data = await musicBrainz("/release/", { query: `barcode:(${barcodes.join(" OR ")})`, limit: 5 });
    const release = (data?.releases ?? []).find((item) => Number(item.score) >= 90 && item["release-group"]?.id);
    if (release) {
      const full = await musicBrainz(`/release-group/${release["release-group"].id}`, { inc: "genres" });
      return pick(full?.genres, null, ALBUM_GENRES);
    }
  }
  return [];
}

// Tags or genres → the top few genre names, most-voted first. Tags can be
// anything ("seen live", "favorites"), so they're kept only when they're on
// MusicBrainz's list of genres. Without a list, `items` must be genres already.
function pick(items, genreNames, howMany) {
  return [...(items ?? [])]
    .filter((item) => item?.name && (!genreNames || genreNames.has(item.name.toLowerCase())))
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
    .slice(0, howMany)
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

export function artistKey(name) {
  return fold(name);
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
