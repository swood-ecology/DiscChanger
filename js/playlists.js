// Album playlists are ordinary Spotify playlists. Album Shuffle reads one as a
// set of albums and plays them album by album, so your lists live in your
// Spotify account: they're on every device, and you can also edit them in the
// Spotify app. Adding an album here adds all its songs to the playlist.

import { CONFIG } from "../config.js";
import { spotify } from "./api.js";
import { store } from "./storage.js";
import { albumsFromPlaylistItems, describeAlbum } from "./albums.js";
import { albumTrackUris } from "./library.js";
import { currentUser } from "./player.js";

const LIST_KEY = "playlists.v1";
export const PLAYLIST_LIST_MAX_AGE_MS = 10 * 60 * 1000;
const PLAYLIST_DESCRIPTION = "Albums for Album Shuffle. Each album plays start to finish.";

export function cachedPlaylists() {
  const cached = store.get(LIST_KEY);
  return Array.isArray(cached?.playlists) ? cached : null;
}

// Your own playlists (and ones you collaborate on), except the one Album
// Shuffle uses to play each shuffle.
export async function fetchMyPlaylists() {
  const user = await currentUser();
  const queueId = store.get("playlistId");
  const playlists = [];

  for (let offset = 0; offset < 2000; offset += 50) {
    const page = await spotify.myPlaylists(offset);
    for (const playlist of page?.items ?? []) {
      if (!playlist?.id) continue;
      const mine = playlist.owner?.id === user.id || playlist.collaborative;
      const isQueue = playlist.id === queueId || (playlist.name === CONFIG.playlistName && playlist.owner?.id === user.id);
      if (mine && !isQueue) playlists.push(describePlaylist(playlist));
    }
    if (!page?.next) break;
  }

  const result = { fetchedAt: Date.now(), playlists };
  store.set(LIST_KEY, result);
  return result;
}

function describePlaylist(playlist) {
  const images = [...(playlist.images ?? [])].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  const thumb = images.find((image) => (image.width ?? 0) >= 160) ?? images[images.length - 1];
  return {
    id: playlist.id,
    uri: playlist.uri ?? `spotify:playlist:${playlist.id}`,
    name: playlist.name || "Untitled playlist",
    thumb: thumb?.url ?? null,
    url: playlist.external_urls?.spotify ?? null,
    songCount: playlist.items?.total ?? playlist.tracks?.total ?? null,
  };
}

// Reads a playlist and groups its songs into albums.
export async function fetchPlaylistAlbums(playlistId) {
  const entries = [];
  for (let offset = 0; ; offset += 100) {
    const page = await spotify.playlistItems(playlistId, offset);
    const items = page?.items ?? [];
    entries.push(...items);
    if (!page?.next || items.length === 0) break;
  }
  return albumsFromPlaylistItems(entries);
}

export async function createAlbumPlaylist(name) {
  const playlist = await spotify.createPlaylist(name, PLAYLIST_DESCRIPTION);
  const described = describePlaylist({ ...playlist, items: { total: 0 } });
  const cached = cachedPlaylists();
  if (cached) store.set(LIST_KEY, { ...cached, playlists: [described, ...cached.playlists] });
  return described;
}

// Adds a whole album to the end of a playlist. `album` can come from your
// library (it already knows its songs) or from a search (it doesn't yet).
export async function addAlbum(playlistId, album) {
  const tracks = album.tracks?.length ? album.tracks : await albumTrackUris({ id: album.id });
  for (const uris of chunk(tracks, 100)) {
    await spotify.addPlaylistItems(playlistId, uris);
  }
  return { ...album, tracks };
}

// Removes every song of an album that's in the playlist.
export async function removeAlbum(playlistId, album) {
  for (const uris of chunk(album.tracks, 100)) {
    await spotify.removePlaylistItems(playlistId, uris);
  }
}

export async function searchAlbums(query) {
  const data = await spotify.searchAlbums(query);
  return (data?.albums?.items ?? []).filter((album) => album?.id).map((album) => ({ ...describeAlbum(album), tracks: [] }));
}

function chunk(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
