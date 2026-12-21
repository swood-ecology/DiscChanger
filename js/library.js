// Reads the albums saved in your Spotify library ("Your Library" → Albums),
// including each album's track list, and caches them in the browser so a
// shuffle doesn't have to re-read the whole library every time.

import { spotify } from "./api.js";
import { store } from "./storage.js";
import { describeAlbum } from "./albums.js";

const CACHE_KEY = "library.v1";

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

// Keeps only what Album Shuffle needs from Spotify's album object.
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
