// Turns a shuffle into music.
//
// Spotify's API can't queue whole albums, and anything queued plays before the
// rest of the current album. So DiscChanger writes the shuffled albums,
// tracks in order, into one private playlist and plays it with Spotify's own
// shuffle off. Spotify then keeps playing album after album on its own, even
// with this page closed or your phone locked.

import { CONFIG } from "../config.js";
import { spotify, SpotifyError, sleep } from "./api.js";
import { store } from "./storage.js";
import { buildShuffle, locateAlbum } from "./shuffle.js";

const SESSION_KEY = "session.v1";
const PLAYLIST_DESCRIPTION =
  "Whole albums in random order, made by DiscChanger. Rewritten every time you shuffle, so don’t add songs here.";

// Names this playlist had in earlier versions, so it's found and renamed.
export const LEGACY_PLAYLIST_NAMES = ["Album Shuffle"];

// Spotify only lists a phone or computer as a device while its Spotify app
// is in use, and a phone's app goes to sleep soon after it stops playing.
export class NoDeviceError extends Error {
  constructor() {
    super("Spotify is asleep on your devices. Open Spotify, then come back here: DiscChanger will start playing.");
    this.name = "NoDeviceError";
  }
}

export function savedSession() {
  const session = store.get(SESSION_KEY);
  return Array.isArray(session?.albums) && session.albums.length ? session : null;
}

export function saveSession(session) {
  store.set(SESSION_KEY, session);
}

let userRequest = null;
export function currentUser() {
  userRequest ??= spotify.me().catch((error) => {
    userRequest = null;
    throw error;
  });
  return userRequest;
}

// Builds a new shuffle, writes it to the playlist and starts playing it.
// `sourceName` is shown in the player, e.g. "your library" or a playlist name.
// `source` is what was shuffled, so albums left out later can be remembered for it.
export async function createShuffle(albums, { albumCount, deviceId, onStep, sourceName = null, source = null } = {}) {
  const { albums: picked, uris } = buildShuffle(albums, { albumCount });
  if (picked.length === 0) throw new Error("There are no albums to shuffle. Save some albums in Spotify, then refresh your library.");

  onStep?.("Getting the DiscChanger playlist ready…");
  const playlist = await ensurePlaylist();

  const chunks = chunk(uris, 100); // Spotify takes at most 100 tracks per request
  for (let i = 0; i < chunks.length; i++) {
    onStep?.(chunks.length > 1 ? `Adding tracks (${i + 1} of ${chunks.length})…` : "Adding tracks…");
    if (i === 0) await spotify.replacePlaylistItems(playlist.id, chunks[i]);
    else await spotify.addPlaylistItems(playlist.id, chunks[i]);
    await sleep(150); // spread requests out instead of bursting
  }

  const session = {
    createdAt: Date.now(),
    playlistId: playlist.id,
    playlistUri: playlist.uri ?? `spotify:playlist:${playlist.id}`,
    albums: picked,
    uris,
    current: 0,
    sourceName,
    source,
  };
  saveSession(session);

  onStep?.("Starting playback…");
  await sleep(400); // give Spotify a moment to see the new playlist contents
  const usedDevice = await playAlbum(session, 0, deviceId);
  await confirmStarted(session, 0, usedDevice);
  return session;
}

// Plays album `index` of the shuffle from its first track.
export async function playAlbum(session, index, deviceId) {
  const album = session.albums[index];
  if (!album) throw new Error("That album isn’t in this shuffle.");

  const usedDevice = await withDeviceFallback(deviceId, (id) =>
    spotify.playContext({ contextUri: session.playlistUri, position: album.start, deviceId: id }),
  );
  session.current = index;
  saveSession(session);

  // Albums only stay whole if Spotify's own shuffle is off. Repeat off stops
  // the shuffle from looping back to the first album when it ends.
  await spotify.setShuffle(false, usedDevice).catch(() => {});
  await spotify.setRepeat("off", usedDevice).catch(() => {});
  return usedDevice;
}

// Takes album `index` out of the shuffle: out of the playing playlist and the
// album order. If it's the album playing, the next one starts. Returns what's
// needed to put it back.
export async function removeAlbum(session, index, deviceId) {
  const album = session.albums[index];
  if (!album) throw new Error("That album isn’t in this shuffle any more.");
  const uris = session.uris.slice(album.start, album.start + album.length);
  for (let i = 0; i < uris.length; i += 100) {
    await spotify.removePlaylistItems(session.playlistId, uris.slice(i, i + 100));
  }

  const wasCurrent = index === session.current;
  session.uris.splice(album.start, album.length);
  session.albums.splice(index, 1);
  restart(session);
  if (index < session.current) session.current--;
  saveSession(session);

  if (wasCurrent) {
    if (index < session.albums.length) {
      await playAlbum(session, index, deviceId); // the next album has moved up into its place
    } else {
      session.current = Math.max(0, session.albums.length - 1);
      saveSession(session);
      await spotify.pause(deviceId).catch(() => {}); // that was the last album
    }
  }
  return { album, uris, index, wasCurrent };
}

// Undo for removeAlbum: puts the album back in its old place. It doesn't
// interrupt what's playing now.
export async function restoreAlbum(session, removed) {
  const index = Math.min(removed.index, session.albums.length);
  const position = index < session.albums.length ? session.albums[index].start : session.uris.length;
  for (let i = 0; i < removed.uris.length; i += 100) {
    await spotify.addPlaylistItems(session.playlistId, removed.uris.slice(i, i + 100), position + i);
  }
  session.uris.splice(position, 0, ...removed.uris);
  session.albums.splice(index, 0, { ...removed.album });
  restart(session);
  if (index <= session.current && session.albums.length > 1) session.current++;
  session.current = Math.min(session.current, session.albums.length - 1);
  saveSession(session);
}

// Each album's position in the playlist, after albums were taken out or put back.
function restart(session) {
  let start = 0;
  for (const album of session.albums) {
    album.start = start;
    start += album.length;
  }
}

export async function resume(deviceId) {
  return withDeviceFallback(deviceId, (id) => spotify.resume(id));
}

export function isPlayingShuffle(playback, session) {
  const uri = playback?.context?.uri ?? "";
  return Boolean(session && uri.includes("playlist") && uri.split(":").pop() === session.playlistId);
}

export async function listDevices() {
  const data = await spotify.devices();
  return (data?.devices ?? []).filter((device) => device.id);
}

// Spotify doesn't guarantee the order of player commands. If shuffle was still
// on when playback began, the first track can be wrong: check once and fix it.
async function confirmStarted(session, index, deviceId) {
  await sleep(1500);
  const playback = await spotify.playbackState().catch(() => null);
  if (!playback) return;
  const rightAlbum = isPlayingShuffle(playback, session) && locateAlbum(session, playback.item) === index;
  if (playback.shuffle_state) await spotify.setShuffle(false, deviceId).catch(() => {});
  if (!rightAlbum) await playAlbum(session, index, deviceId);
}

// Runs a player command. If Spotify has no active device (404), picks one of
// the user's available devices and tries again there.
async function withDeviceFallback(deviceId, command) {
  try {
    await command(deviceId);
    return deviceId;
  } catch (error) {
    if (!(error instanceof SpotifyError) || error.status !== 404) throw error;
    const devices = (await listDevices()).filter((device) => !device.is_restricted && device.id !== deviceId);
    const fallback =
      devices.find((device) => device.is_active) ??
      devices.find((device) => device.type === "Smartphone") ??
      devices.find((device) => device.type === "Computer") ??
      devices[0];
    if (!fallback) throw new NoDeviceError();
    await command(fallback.id);
    return fallback.id;
  }
}

async function ensurePlaylist() {
  const user = await currentUser();

  let playlist = null;
  const savedId = store.get("playlistId");
  if (savedId) {
    try {
      const found = await spotify.playlist(savedId);
      if (found?.owner?.id === user.id) playlist = found;
    } catch (error) {
      if (!(error instanceof SpotifyError) || ![403, 404].includes(error.status)) throw error;
    }
  }

  // Signed in on another device before? Reuse that playlist instead of making a second one.
  playlist ??= await findOwnPlaylist([CONFIG.playlistName, ...LEGACY_PLAYLIST_NAMES], user.id);
  if (!playlist) {
    playlist = await spotify.createPlaylist(CONFIG.playlistName, PLAYLIST_DESCRIPTION);
  } else if (playlist.name !== CONFIG.playlistName) {
    // Made by an earlier version under another name: give it the current one.
    await spotify
      .updatePlaylist(playlist.id, { name: CONFIG.playlistName, description: PLAYLIST_DESCRIPTION })
      .catch(() => {});
  }
  store.set("playlistId", playlist.id);
  return playlist;
}

async function findOwnPlaylist(names, ownerId) {
  for (let offset = 0; offset < 500; offset += 50) {
    const page = await spotify.myPlaylists(offset);
    const match = (page?.items ?? []).find((playlist) => names.includes(playlist?.name) && playlist.owner?.id === ownerId);
    if (match) return match;
    if (!page?.next) break;
  }
  return null;
}

// A link that opens the playing playlist in the Spotify app (or the web
// player when the app isn't installed). Opening it also wakes Spotify up.
export function spotifyAppLink(session) {
  return session?.playlistId ? `https://open.spotify.com/playlist/${session.playlistId}` : "https://open.spotify.com/";
}

function chunk(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
