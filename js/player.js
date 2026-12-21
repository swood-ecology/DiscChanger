// Turns a shuffle into music.
//
// Spotify's API can't queue whole albums, and anything queued plays before the
// rest of the current album. So Album Shuffle writes the shuffled albums,
// tracks in order, into one private playlist and plays it with Spotify's own
// shuffle off. Spotify then keeps playing album after album on its own, even
// with this page closed or your phone locked.

import { CONFIG } from "../config.js";
import { spotify, SpotifyError, sleep } from "./api.js";
import { store } from "./storage.js";
import { buildShuffle, locateAlbum } from "./shuffle.js";

const SESSION_KEY = "session.v1";
const PLAYLIST_DESCRIPTION =
  "Whole albums in random order, made by Album Shuffle. Rewritten every time you shuffle, so don’t add songs here.";

export class NoDeviceError extends Error {
  constructor() {
    super("Spotify isn’t open on any of your devices. Open the Spotify app on your phone, computer or speaker, then try again.");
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
export async function createShuffle(albums, { albumCount, deviceId, onStep, sourceName = null } = {}) {
  const { albums: picked, uris } = buildShuffle(albums, { albumCount });
  if (picked.length === 0) throw new Error("There are no albums to shuffle. Save some albums in Spotify, then refresh your library.");

  onStep?.("Finding your Album Shuffle playlist…");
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

  const savedId = store.get("playlistId");
  if (savedId) {
    try {
      const playlist = await spotify.playlist(savedId);
      if (playlist?.owner?.id === user.id) return playlist;
    } catch (error) {
      if (!(error instanceof SpotifyError) || ![403, 404].includes(error.status)) throw error;
    }
  }

  // Signed in on another device before? Reuse that playlist instead of making a second one.
  const existing = await findOwnPlaylist(CONFIG.playlistName, user.id);
  const playlist = existing ?? (await spotify.createPlaylist(CONFIG.playlistName, PLAYLIST_DESCRIPTION));
  store.set("playlistId", playlist.id);
  return playlist;
}

async function findOwnPlaylist(name, ownerId) {
  for (let offset = 0; offset < 500; offset += 50) {
    const page = await spotify.myPlaylists(offset);
    const match = (page?.items ?? []).find((playlist) => playlist?.name === name && playlist.owner?.id === ownerId);
    if (match) return match;
    if (!page?.next) break;
  }
  return null;
}

function chunk(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
