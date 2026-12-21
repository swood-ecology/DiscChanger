// Genres for your albums, from Deezer's public music catalog. Spotify doesn't
// share genres with apps like DiscChanger; Deezer does, without a key. Your
// DiscChanger site does the asking (netlify/functions/lists.mjs), 20 albums
// per request, and keeps the results under your Spotify account, so each
// album is looked up once and your other devices get the genres straight away.
//
// Deezer's genres are broad, like a record shop's sections: Pop, Rock, Jazz,
// Soul & Funk, Classical… It has no Christmas section, so albums with
// Christmas or holiday in the title also get "Christmas".

import { callSite, ListsError } from "./lists.js";
import { store } from "./storage.js";

const CACHE_KEY = "albumGenres.deezer.v1"; // { albums: { id: { g: [genres], t } } }
const LOOK_AGAIN_AFTER_MS = 30 * 24 * 60 * 60 * 1000; // albums Deezer didn't know: try again after 30 days
const BATCH = 20; // albums per request to your site (it looks several up at once)
const CHRISTMAS = /christmas|xmas|holiday|noël|noel|navidad|weihnacht/i;

export class GenreLookupError extends Error {
  constructor(message) {
    super(message);
    this.name = "GenreLookupError";
  }
}

export function cachedGenres() {
  return { albums: store.get(CACHE_KEY)?.albums ?? {} };
}

// The genres of one album.
export function albumGenres(album, known) {
  const genres = new Set(known.albums[album.id]?.g ?? []);
  if (CHRISTMAS.test(album.name)) genres.add("Christmas");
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

// Looks up every album that isn't known yet. Calls onUpdate(known, { done, total })
// as results come in.
export async function findGenres(albums, onUpdate) {
  const known = cachedGenres();

  // What your other devices already found. Without the site, genres can't be looked up.
  const { status, data } = await callSite("api/genres", "GET");
  if (status !== 200) throw new GenreLookupError(data?.error ?? `Your DiscChanger site couldn’t load genres (${status}).`);
  for (const [id, entry] of Object.entries(data?.albums ?? {})) {
    if (!known.albums[id] || (entry?.t ?? 0) > (known.albums[id].t ?? 0)) known.albums[id] = entry;
  }
  store.set(CACHE_KEY, known);

  const queue = albums.filter((album) => needsLookup(known.albums[album.id]));
  const total = queue.length;
  let done = 0;
  onUpdate?.(known, { done, total });

  let failures = 0;
  while (queue.length) {
    const batch = queue.slice(0, BATCH);
    let reply;
    try {
      const { status: replyStatus, data: replyData } = await callSite("api/genres", "POST", {
        albums: batch.map((album) => ({ id: album.id, upc: album.upc ?? "", name: album.name, artist: album.artists[0] ?? "" })),
      });
      if (replyStatus !== 200) throw new Error(replyData?.error ?? `status ${replyStatus}`);
      reply = replyData;
      failures = 0;
    } catch (error) {
      if (error instanceof ListsError && error.unavailable) throw error;
      failures++;
      if (failures >= 5) throw new GenreLookupError("Genres couldn’t be looked up right now. DiscChanger will try again later.");
      await sleep(2000 * 2 ** (failures - 1));
      continue;
    }

    const found = reply?.albums ?? {};
    Object.assign(known.albums, found);
    store.set(CACHE_KEY, known);
    const remaining = new Set(reply?.remaining ?? []);
    const handled = batch.filter((album) => !remaining.has(album.id));
    queue.splice(0, BATCH, ...batch.filter((album) => remaining.has(album.id)));
    done += handled.length;
    onUpdate?.(known, { done, total });
    if (reply?.retryAfter) {
      await sleep(reply.retryAfter * 1000); // Deezer asked us to slow down
    } else if (handled.length === 0) {
      failures++; // no progress and no reason given: don't loop forever
      if (failures >= 5) throw new GenreLookupError("Genres couldn’t be looked up right now. DiscChanger will try again later.");
      await sleep(2000 * 2 ** (failures - 1));
    }
  }
  return known;
}

function needsLookup(entry) {
  if (!entry) return true;
  return (entry.g ?? []).length === 0 && Date.now() - (entry.t ?? 0) > LOOK_AGAIN_AFTER_MS;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
