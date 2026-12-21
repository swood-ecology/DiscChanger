// Your Spotify playlists, read as sets of albums. DiscChanger doesn't change
// them: it groups each playlist's songs by album and plays album by album.

import { CONFIG } from "../config.js";
import { spotify } from "./api.js";
import { albumsFromPlaylistItems } from "./albums.js";
import { currentUser, LEGACY_PLAYLIST_NAMES } from "./player.js";
import { store } from "./storage.js";

// Playlists you made and ones you follow (except Spotify's own editorial
// playlists, which apps can't read), without DiscChanger's playing playlist.
export async function fetchMyPlaylists() {
  const user = await currentUser();
  const queueId = store.get("playlistId");
  const queueNames = [CONFIG.playlistName, ...LEGACY_PLAYLIST_NAMES];
  const playlists = [];

  for (let offset = 0; offset < 2000; offset += 50) {
    const page = await spotify.myPlaylists(offset);
    for (const playlist of page?.items ?? []) {
      if (!playlist?.id || playlist.owner?.id === "spotify") continue;
      const isQueue = playlist.id === queueId || (queueNames.includes(playlist.name) && playlist.owner?.id === user.id);
      if (!isQueue) playlists.push(describePlaylist(playlist));
    }
    if (!page?.next) break;
  }
  return playlists;
}

function describePlaylist(playlist) {
  const images = [...(playlist.images ?? [])].sort((a, b) => (a.width ?? 0) - (b.width ?? 0));
  const thumb = images.find((image) => (image.width ?? 0) >= 160) ?? images[images.length - 1];
  return {
    id: playlist.id,
    name: playlist.name || "Untitled playlist",
    owner: playlist.owner?.display_name ?? null,
    thumb: thumb?.url ?? null,
    url: playlist.external_urls?.spotify ?? `https://open.spotify.com/playlist/${playlist.id}`,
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
