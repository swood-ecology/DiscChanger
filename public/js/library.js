// Reads the albums saved in your Spotify library ("Your Library" → Albums),
// including each album's track list, and caches them in the browser so a
// shuffle doesn't have to re-read the whole library every time.

import { spotify, SpotifyError } from "./api.js";
import { store } from "./storage.js";
import { describeAlbum } from "./albums.js";

const CACHE_KEY = "library.v2"; // v2 adds artist IDs, which genres need

// Re-read the library in the background when the copy is older than this.
export const LIBRARY_MAX_AGE_MS = 12 * 60 * 60 * 1000;

export function cachedLibrary() {
  const library = store.get(CACHE_KEY);
  return Array.isArray(library?.albums) ? library : null;
}

export async function fetchLibrary(onProgress) {
  const albums = [];
  let offset = 0;
  let total = 0;

  do {
    const page = await spotify.savedAlbums(offset);
    const items = page?.items ?? [];
    total = page?.total ?? 0;
    for (const item of items) {
      if (item?.album?.id) albums.push(await normalizeAlbum(item.album));
    }
    offset += items.length;
    onProgress?.(albums.length, total);
    if (items.length === 0) break;
  } while (offset < total);

  const library = { fetchedAt: Date.now(), albums };
  store.set(CACHE_KEY, library); // if storage is full, we just skip caching
  return library;
}

// Keeps only what DiscChanger needs from Spotify's album object.
async function normalizeAlbum(album) {
  return { ...describeAlbum(album), tracks: await albumTrackUris(album) };
}

// An album's songs in order. The saved-albums response includes up to 50
// tracks; longer albums (box sets, big holiday compilations) need more pages.
export async function albumTrackUris(album) {
  let tracks = album.tracks?.items ?? [];
  let more = album.tracks ? Boolean(album.tracks.next) || tracks.length < (album.tracks.total ?? 0) : true;
  while (more) {
    const page = await spotify.albumTracks(album.id, tracks.length);
    const items = page?.items ?? [];
    tracks = tracks.concat(items);
    more = items.length > 0 && Boolean(page?.next);
  }
  return tracks.filter((track) => track?.uri && !track.is_local).map((track) => track.uri);
}

// ---------------------------------------------------------------- albums outside your library

const TRACKS_KEY = "albumTracks.v1";
const TRACKS_CACHE_LIMIT = 1500;

// Album playlists store albums without their songs. This adds each album's
// songs: from your library when it's there, then from a browser cache, and
// otherwise from Spotify (20 albums per request).
export async function albumsWithTracks(albums, libraryAlbums = [], onProgress) {
  const fromLibrary = new Map(libraryAlbums.map((album) => [album.id, album.tracks]));
  const cache = store.get(TRACKS_KEY, {});
  const missing = albums.map((album) => album.id).filter((id) => !fromLibrary.has(id) && !cache[id]?.length);

  let done = 0;
  for (let i = 0; i < missing.length; i += 20) {
    const ids = missing.slice(i, i + 20);
    try {
      const data = await spotify.severalAlbums(ids);
      for (const album of data?.albums ?? []) {
        if (album?.id) cache[album.id] = await albumTrackUris(album);
      }
    } catch (error) {
      // If the batch request isn't allowed, ask for each album on its own.
      if (!(error instanceof SpotifyError) || ![400, 403, 404].includes(error.status)) throw error;
      for (const id of ids) cache[id] = await albumTrackUris({ id });
    }
    done += ids.length;
    onProgress?.(done, missing.length);
  }

  // Keep the cache from growing without limit: drop the oldest entries.
  const keys = Object.keys(cache);
  for (const key of keys.slice(0, Math.max(0, keys.length - TRACKS_CACHE_LIMIT))) delete cache[key];
  store.set(TRACKS_KEY, cache);

  return albums
    .map((album) => ({ ...album, tracks: fromLibrary.get(album.id) ?? cache[album.id] ?? [] }))
    .filter((album) => album.tracks.length > 0);
}

// Spotify returns at most 10 albums per search.
export async function searchSpotifyAlbums(query) {
  const data = await spotify.searchAlbums(query);
  return (data?.albums?.items ?? []).filter((album) => album?.id).map((album) => ({ ...describeAlbum(album), tracks: [] }));
}

// ---------------------------------------------------------------- genres

const GENRES_KEY = "artistGenres.v1";
const GENRES_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// Spotify gives genres to artists, not albums. An album's genres are those
// of its artists. Returns [{ genre, albumIds }], biggest genres first.
export async function libraryGenres(albums, onProgress) {
  const cached = store.get(GENRES_KEY);
  const fresh = cached && Date.now() - cached.fetchedAt < GENRES_MAX_AGE_MS;
  const genresByArtist = fresh ? { ...cached.genres } : {};

  const artistIds = [...new Set(albums.flatMap((album) => album.artistIds ?? []))];
  const missing = artistIds.filter((id) => !(id in genresByArtist));
  for (let i = 0; i < missing.length; i += 50) {
    const ids = missing.slice(i, i + 50);
    const data = await spotify.severalArtists(ids);
    for (const artist of data?.artists ?? []) {
      if (artist?.id) genresByArtist[artist.id] = (artist.genres ?? []).slice(0, 12);
    }
    for (const id of ids) genresByArtist[id] ??= []; // unknown artists: no genres
    onProgress?.(Math.min(i + 50, missing.length), missing.length);
  }
  store.set(GENRES_KEY, { fetchedAt: fresh ? cached.fetchedAt : Date.now(), genres: genresByArtist });

  const albumsByGenre = new Map();
  for (const album of albums) {
    const genres = new Set((album.artistIds ?? []).flatMap((id) => genresByArtist[id] ?? []));
    for (const genre of genres) {
      if (!albumsByGenre.has(genre)) albumsByGenre.set(genre, []);
      albumsByGenre.get(genre).push(album.id);
    }
  }
  return [...albumsByGenre]
    .map(([genre, albumIds]) => ({ genre, albumIds }))
    .sort((a, b) => b.albumIds.length - a.albumIds.length || a.genre.localeCompare(b.genre));
}
