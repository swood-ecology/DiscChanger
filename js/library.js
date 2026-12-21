// Reads the albums saved in your Spotify library ("Your Library" → Albums),
// including each album's track list, and caches them in the browser so a
// shuffle doesn't have to re-read the whole library every time.

import { spotify } from "./api.js";
import { store } from "./storage.js";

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
  let tracks = album.tracks?.items ?? [];
  const totalTracks = album.tracks?.total ?? album.total_tracks ?? tracks.length;

  // The saved-albums response includes up to 50 tracks. Fetch the rest
  // for longer albums (box sets, big holiday compilations).
  while (tracks.length < totalTracks) {
    const page = await spotify.albumTracks(album.id, tracks.length);
    const more = page?.items ?? [];
    if (more.length === 0) break;
    tracks = tracks.concat(more);
  }

  const playable = tracks.filter((track) => track?.uri && !track.is_local);
  const images = [...(album.images ?? [])].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const thumb = [...images].reverse().find((image) => (image.width ?? 0) >= 160) ?? images[images.length - 1];

  return {
    id: album.id,
    uri: album.uri,
    name: album.name,
    artists: (album.artists ?? []).map((artist) => artist.name),
    type: album.album_type, // "album", "single" or "compilation"
    year: (album.release_date ?? "").slice(0, 4),
    image: images[0]?.url ?? null,
    thumb: thumb?.url ?? null,
    url: album.external_urls?.spotify ?? null,
    tracks: playable.map((track) => track.uri),
  };
}
