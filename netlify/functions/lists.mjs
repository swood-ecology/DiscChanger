// Saves and loads each person's DiscChanger playlists (lists of albums), and
// the album genres their devices found on MusicBrainz.
//
// GET  /api/lists   → { lists, version }
// PUT  /api/lists   ← { lists, version } → { version }
// GET  /api/genres  → { albums: { albumId: { g, t } }, artists: { artistName: { g, t } } }
// PUT  /api/genres  ← { albums: {…}, artists: {…} } → { albums, artists }   (adds to what's saved; counts back)
//
// Requests carry the person's Spotify access token. The function asks Spotify
// who that is and keeps their lists under their Spotify account, so everyone
// only ever sees their own. The lists live in Netlify Blobs, Netlify's
// built-in storage, which needs no setup.
//
// `version` stops two devices from overwriting each other: a save only goes
// through if nobody else has saved since this device last loaded.

import { getStore } from "@netlify/blobs";

export const config = { path: ["/api/lists", "/api/genres"] };

const MAX_BODY_BYTES = 1_000_000;
const MAX_LISTS = 200;
const MAX_ALBUMS_PER_LIST = 2_000;

export default async (request) => {
  const user = await spotifyUser(request.headers.get("authorization"));
  if (user.error) return json({ error: user.error }, user.status);

  const store = getStore({ name: "album-lists", consistency: "strong" });
  if (new URL(request.url).pathname.endsWith("/genres")) return genres(request, store, `users/${user.id}/genres`);
  const key = `users/${user.id}`;

  if (request.method === "GET") {
    const entry = await store.getWithMetadata(key, { type: "json" });
    return json({ lists: entry?.data?.lists ?? [], version: entry?.etag ?? null });
  }

  if (request.method === "PUT") {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return json({ error: "That’s too much to save at once." }, 413);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: "The request wasn’t valid JSON." }, 400);
    }
    const lists = cleanLists(body?.lists);
    if (!lists) return json({ error: "The album playlists weren’t in the expected format." }, 400);

    const result = await store.setJSON(
      key,
      { lists, savedAt: new Date().toISOString() },
      body.version ? { onlyIfMatch: body.version } : { onlyIfNew: true },
    );
    if (!result.modified) {
      // Someone saved from another device in the meantime: send back theirs.
      const current = await store.getWithMetadata(key, { type: "json" });
      return json(
        { error: "changed", lists: current?.data?.lists ?? [], version: current?.etag ?? null },
        409,
      );
    }
    return json({ version: result.etag ?? null });
  }

  return json({ error: "Method not allowed" }, 405);
};

// ---------------------------------------------------------------- genres

const MAX_GENRE_ENTRIES = 20_000; // per kind

async function genres(request, store, key) {
  if (request.method === "GET") {
    const entry = await store.getWithMetadata(key, { type: "json" });
    return json({ albums: entry?.data?.albums ?? {}, artists: entry?.data?.artists ?? {} });
  }
  if (request.method !== "PUT") return json({ error: "Method not allowed" }, 405);

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return json({ error: "That’s too much to save at once." }, 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "The request wasn’t valid JSON." }, 400);
  }
  const albums = cleanGenreEntries(body?.albums ?? {}, (id) => /^[A-Za-z0-9]{1,64}$/.test(id));
  const artists = cleanGenreEntries(body?.artists ?? {}, (name) => name.length > 0 && name.length <= 200);
  if (!albums || !artists) return json({ error: "The genres weren’t in the expected format." }, 400);

  // Add to what's saved. Two devices can save at once, so retry when the
  // saved copy changed in between.
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await store.getWithMetadata(key, { type: "json" });
    const merged = {
      albums: { ...(current?.data?.albums ?? {}), ...albums },
      artists: { ...(current?.data?.artists ?? {}), ...artists },
    };
    const counts = { albums: Object.keys(merged.albums).length, artists: Object.keys(merged.artists).length };
    if (counts.albums > MAX_GENRE_ENTRIES || counts.artists > MAX_GENRE_ENTRIES) return json({ error: "Too many entries." }, 413);
    const result = await store.setJSON(key, merged, current?.etag ? { onlyIfMatch: current.etag } : { onlyIfNew: true });
    if (result.modified) return json(counts);
  }
  return json({ error: "Couldn’t save the genres. Try again." }, 409);
}

function cleanGenreEntries(entries, validKey) {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return null;
  const pairs = Object.entries(entries);
  if (pairs.length > 2_000) return null;
  const cleaned = {};
  for (const [key, entry] of pairs) {
    if (!validKey(key) || !entry || typeof entry !== "object") continue;
    cleaned[key] = {
      g: Array.isArray(entry.g) ? entry.g.slice(0, 8).map((genre) => text(genre, 60).toLowerCase()).filter(Boolean) : [],
      t: Number.isFinite(entry.t) ? entry.t : Date.now(),
    };
  }
  return cleaned;
}

// ---------------------------------------------------------------- who is asking

// Spotify tokens last an hour. Remember who a token belongs to for a few
// minutes, so saving several edits doesn't ask Spotify every time.
const knownTokens = new Map();
const TOKEN_MEMORY_MS = 5 * 60 * 1000;

async function spotifyUser(header) {
  const token = header?.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return { error: "Sign in to Spotify first.", status: 401 };

  const known = knownTokens.get(token);
  if (known && known.until > Date.now()) return { id: known.id };

  let response;
  try {
    response = await fetch("https://api.spotify.com/v1/me", { headers: { Authorization: `Bearer ${token}` } });
  } catch {
    return { error: "Couldn’t reach Spotify to check who you are. Try again.", status: 502 };
  }
  if (response.status === 401) return { error: "Your Spotify sign-in has expired.", status: 401 };
  if (response.status === 429) return { error: "Spotify is busy. Try again in a minute.", status: 503 };
  if (!response.ok) return { error: "Spotify couldn’t confirm who you are.", status: 403 };

  const me = await response.json();
  // account_id is Spotify's stable identifier for linking accounts.
  const id = String(me.account_id ?? me.id ?? "").replace(/[^A-Za-z0-9_-]/g, "");
  if (!id) return { error: "Spotify didn’t say who you are.", status: 403 };

  if (knownTokens.size > 500) knownTokens.clear();
  knownTokens.set(token, { id, until: Date.now() + TOKEN_MEMORY_MS });
  return { id };
}

// ---------------------------------------------------------------- checking what's saved

// Keeps only the fields the app uses, with sensible limits, so nothing odd
// ends up in storage.
function cleanLists(lists) {
  if (!Array.isArray(lists) || lists.length > MAX_LISTS) return null;
  const cleaned = [];
  for (const list of lists) {
    if (!list || typeof list !== "object" || !Array.isArray(list.albums)) return null;
    if (list.albums.length > MAX_ALBUMS_PER_LIST) return null;
    const id = text(list.id, 64);
    if (!id) return null;
    cleaned.push({
      id,
      name: text(list.name, 100) || "Untitled",
      createdAt: text(list.createdAt, 40),
      albums: list.albums.map(cleanAlbum).filter(Boolean),
    });
  }
  return cleaned;
}

function cleanAlbum(album) {
  const id = text(album?.id, 64);
  if (!id || !/^[A-Za-z0-9]+$/.test(id)) return null;
  return {
    id,
    name: text(album.name, 300) || "Untitled album",
    artists: Array.isArray(album.artists) ? album.artists.slice(0, 20).map((artist) => text(artist, 200)).filter(Boolean) : [],
    year: text(album.year, 4),
    image: url(album.image, "https://i.scdn.co/"),
    thumb: url(album.thumb, "https://i.scdn.co/"),
    url: url(album.url, "https://open.spotify.com/"),
  };
}

function text(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function url(value, prefix) {
  return typeof value === "string" && value.startsWith(prefix) && value.length < 500 ? value : null;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
