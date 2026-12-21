// Thin wrapper around the Spotify Web API.
// Handles the access token, one retry after a 401, and Spotify's two kinds of
// 429: short rate limits (wait and retry) and quota limits (stop and report).
// Docs: https://developer.spotify.com/personal/documentation/web-api/concepts/rate-limits-personal

import { getAccessToken, refreshAccessToken } from "./auth.js";

const BASE_URL = "https://api.spotify.com/v1";
const MAX_RATE_LIMIT_WAIT_S = 30;

export class SpotifyError extends Error {
  constructor(message, { status = 0, reason = null, retryAfter = null } = {}) {
    super(message);
    this.name = "SpotifyError";
    this.status = status;
    this.reason = reason;
    this.retryAfter = retryAfter;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function api(path, { method = "GET", query, body, maxRetries = 3 } = {}) {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }

  for (let attempt = 0; ; attempt++) {
    const token = await getAccessToken();
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new SpotifyError("Can’t reach Spotify. Check your connection and try again.");
    }

    // The token can expire between our check and Spotify's: refresh once.
    if (response.status === 401 && attempt === 0) {
      await refreshAccessToken();
      continue;
    }

    if (response.status === 429) {
      const retryAfter = readRetryAfter(response);
      const data = await readJson(response);
      const reason = data?.error?.reason ?? null;
      const tooLong = retryAfter !== null && retryAfter > MAX_RATE_LIMIT_WAIT_S;
      if (reason === "QUOTA_EXCEEDED" || attempt >= maxRetries || tooLong) {
        throw new SpotifyError(data?.error?.message || "Too many requests", { status: 429, reason, retryAfter });
      }
      await sleep((retryAfter ?? 1) * 1000);
      continue;
    }

    const { data, text } = await readBody(response);
    if (!response.ok) {
      // Some errors come back as plain text rather than JSON, e.g. the
      // "user may not be registered" 403. Keep that text: it's the useful part.
      throw new SpotifyError(data?.error?.message || text.trim().slice(0, 300) || `Spotify returned an error (${response.status}).`, {
        status: response.status,
        reason: data?.error?.reason ?? null,
      });
    }
    return data; // null for empty responses like 204 No Content
  }
}

function readRetryAfter(response) {
  const seconds = Number(response.headers.get("Retry-After") ?? NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

async function readJson(response) {
  return (await readBody(response)).data;
}

async function readBody(response) {
  const text = await response.text().catch(() => "");
  if (!text) return { data: null, text: "" };
  try {
    return { data: JSON.parse(text), text };
  } catch {
    return { data: null, text };
  }
}

// True for Spotify's "this account isn't on the app's allowlist" answer.
export function isNotRegistered(error) {
  return error instanceof SpotifyError && error.status === 403 && /not be registered|developer\.spotify\.com\/dashboard/i.test(error.message);
}

// Every endpoint DiscChanger uses, in one place.
export const spotify = {
  me: () => api("/me"),

  // Library
  savedAlbums: (offset = 0) => api("/me/albums", { query: { limit: 50, offset } }),
  albumTracks: (albumId, offset = 0) => api(`/albums/${albumId}/tracks`, { query: { limit: 50, offset } }),
  severalAlbums: (ids) => api("/albums", { query: { ids: ids.join(",") } }), // up to 20 IDs

  // Playlists
  myPlaylists: (offset = 0) => api("/me/playlists", { query: { limit: 50, offset } }),
  playlist: (id) => api(`/playlists/${id}`, { query: { fields: "id,name,uri,owner(id)" } }),
  createPlaylist: (name, description) =>
    api("/me/playlists", { method: "POST", body: { name, description, public: false } }),
  updatePlaylist: (id, details) => api(`/playlists/${id}`, { method: "PUT", body: details }),
  playlistItems: (id, offset = 0) => api(`/playlists/${id}/items`, { query: { limit: 100, offset } }),
  replacePlaylistItems: (id, uris) => api(`/playlists/${id}/items`, { method: "PUT", body: { uris } }),
  addPlaylistItems: (id, uris, position) =>
    api(`/playlists/${id}/items`, { method: "POST", body: position === undefined ? { uris } : { uris, position } }),
  removePlaylistItems: (id, uris) =>
    api(`/playlists/${id}/items`, { method: "DELETE", body: { items: uris.map((uri) => ({ uri })) } }),

  // Search (Spotify returns at most 10 results per request)
  searchAlbums: (query) => api("/search", { query: { q: query, type: "album", limit: 10 } }),

  // Player (needs Spotify Premium)
  playbackState: () => api("/me/player"),
  devices: () => api("/me/player/devices"),
  playContext: ({ contextUri, position = 0, deviceId }) =>
    api("/me/player/play", {
      method: "PUT",
      query: { device_id: deviceId },
      body: { context_uri: contextUri, offset: { position }, position_ms: 0 },
    }),
  resume: (deviceId) => api("/me/player/play", { method: "PUT", query: { device_id: deviceId } }),
  pause: (deviceId) => api("/me/player/pause", { method: "PUT", query: { device_id: deviceId } }),
  next: (deviceId) => api("/me/player/next", { method: "POST", query: { device_id: deviceId } }),
  previous: (deviceId) => api("/me/player/previous", { method: "POST", query: { device_id: deviceId } }),
  setShuffle: (on, deviceId) => api("/me/player/shuffle", { method: "PUT", query: { state: on, device_id: deviceId } }),
  setRepeat: (mode, deviceId) => api("/me/player/repeat", { method: "PUT", query: { state: mode, device_id: deviceId } }),
  transfer: (deviceId, play) => api("/me/player", { method: "PUT", body: { device_ids: [deviceId], play } }),
};
