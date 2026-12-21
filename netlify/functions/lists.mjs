// Saves and loads each person's DiscChanger playlists (lists of albums), and
// looks up album genres on Deezer.
//
// GET  /api/lists   → { lists, version }
// PUT  /api/lists   ← { lists, version } → { version }
// GET  /api/genres  → { albums: { spotifyAlbumId: { g: [genres], t } } }
// POST /api/genres  ← { albums: [{ id, upc, name, artist }] }
//                   → { albums: { id: { g, t } }, remaining: [ids], retryAfter }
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
  if (new URL(request.url).pathname.endsWith("/genres")) return genres(request, store, `users/${user.id}/album-genres`);
  const key = `users/${user.id}`;

  if (request.method === "GET") {
    const entry = await store.getWithMetadata(key, { type: "json" });
    const reply = { lists: entry?.data?.lists ?? [], version: entry?.etag ?? null };
    // v3 also saved left-out albums here. Say so, so the page saves once and they're gone.
    if (entry?.data?.exclusions && Object.keys(entry.data.exclusions).length) reply.exclusions = entry.data.exclusions;
    return json(reply);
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

// ---------------------------------------------------------------- genres, from Deezer

// Spotify doesn't share genres with apps like DiscChanger, but Deezer's public
// catalog does, with no key needed. Deezer doesn't let web pages call it
// directly, so this function asks on the page's behalf. Albums are matched by
// barcode (UPC), which Spotify provides, or else by title and artist.

const DEEZER = "https://api.deezer.com";
const DEEZER_SPACING_MS = 125; // at most 8 requests a second; Deezer allows about 10
const ALBUMS_AT_ONCE = 5; // albums looked up side by side, so waiting on one answer doesn't hold up the rest
const TIME_BUDGET_MS = 7_000; // stop starting new albums after this; the page sends the rest
const MAX_ALBUMS_PER_REQUEST = 25;

class DeezerBusy extends Error {}

async function genres(request, store, key) {
  if (request.method === "GET") {
    const entry = await store.getWithMetadata(key, { type: "json" });
    return json({ albums: entry?.data?.albums ?? {} });
  }
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

  let body;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return json({ error: "The request wasn’t valid JSON." }, 400);
  }
  const albums = (Array.isArray(body?.albums) ? body.albums : [])
    .slice(0, MAX_ALBUMS_PER_REQUEST)
    .map((album) => ({
      id: text(album?.id, 64),
      upc: text(album?.upc, 20).replace(/\D/g, ""),
      name: text(album?.name, 300),
      artist: text(album?.artist, 200),
    }))
    .filter((album) => /^[A-Za-z0-9]+$/.test(album.id));
  if (albums.length === 0) return json({ error: "No albums to look up." }, 400);

  // A few albums at a time. Each album's own requests go one after another;
  // the shared pacing in deezer() keeps the total under Deezer's limit.
  const started = Date.now();
  const found = {};
  let retryAfter = 0;
  let next = 0;
  const worker = async () => {
    while (next < albums.length && !retryAfter && Date.now() - started < TIME_BUDGET_MS) {
      const album = albums[next++];
      try {
        found[album.id] = { g: await deezerGenres(album), t: Date.now() };
      } catch (error) {
        if (!(error instanceof DeezerBusy)) throw error;
        retryAfter = 5; // Deezer says slow down: the page waits, then sends the rest
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ALBUMS_AT_ONCE, albums.length) }, worker));

  if (Object.keys(found).length) await saveGenres(store, key, found);
  return json({
    albums: found,
    remaining: albums.map((album) => album.id).filter((id) => !found[id]),
    retryAfter,
  });
}

async function saveGenres(store, key, found) {
  // Two devices can save at once, so retry when the saved copy changed in between.
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await store.getWithMetadata(key, { type: "json" });
    const albums = { ...(current?.data?.albums ?? {}), ...found };
    const result = await store.setJSON(key, { albums }, current?.etag ? { onlyIfMatch: current.etag } : { onlyIfNew: true });
    if (result.modified) return;
  }
}

async function deezerGenres(album) {
  // 1. By barcode. Spotify and Deezer sometimes write the same barcode with a
  //    different number of leading zeros.
  const digits = album.upc.replace(/^0+/, "");
  const barcodes = digits.length >= 8 ? [...new Set([digits.padStart(12, "0"), digits.padStart(13, "0"), digits])] : [];
  for (const barcode of barcodes) {
    const found = await deezer(`/album/upc:${barcode}`);
    if (found?.id) return genreNames(found);
  }

  // 2. By title and artist.
  if (album.name && album.artist) {
    const title = cleanTitle(album.name);
    const query = `artist:"${album.artist.replace(/"/g, "")}" album:"${title.replace(/"/g, "")}"`;
    const results = await deezer(`/search/album?q=${encodeURIComponent(query)}&limit=5`);
    const match = (results?.data ?? []).find(
      (item) => sameTitle(item?.title, title) && simple(item?.artist?.name) === simple(album.artist),
    );
    if (match?.id) {
      const full = await deezer(`/album/${match.id}`);
      if (full?.id) return genreNames(full);
    }
  }
  return [];
}

function genreNames(album) {
  return (album.genres?.data ?? [])
    .map((genre) => text(genre?.name, 60).trim())
    .filter(Boolean)
    .slice(0, 4);
}

let nextDeezerSlot = 0;

// Requests start at least DEEZER_SPACING_MS apart, but don't wait for each
// other to finish: answers from France take a while to reach Netlify.
async function deezer(path) {
  const slot = Math.max(Date.now(), nextDeezerSlot);
  nextDeezerSlot = slot + DEEZER_SPACING_MS;
  if (slot > Date.now()) await new Promise((resolve) => setTimeout(resolve, slot - Date.now()));

  let response;
  try {
    response = await fetch(DEEZER + path, { headers: { "User-Agent": "DiscChanger (personal album shuffler)" } });
  } catch {
    throw new DeezerBusy();
  }
  if (response.status === 429 || response.status >= 500) throw new DeezerBusy();
  const data = await response.json().catch(() => null);
  if (data?.error) {
    if (data.error.code === 4 || data.error.code === 700) throw new DeezerBusy(); // quota / busy
    return null; // 800 "no data" and the like: not found
  }
  return data;
}

// "Abbey Road (Remastered 2019)" → "Abbey Road"
const EDITION_WORDS = /deluxe|remaster|edition|expanded|anniversary|bonus|version|reissue|mono|stereo|super/i;

function cleanTitle(title) {
  let cleaned = String(title ?? "");
  cleaned = cleaned.replace(/\s*[([][^)\]]*[)\]]/g, (part) => (EDITION_WORDS.test(part) ? "" : part));
  cleaned = cleaned.replace(/\s+-\s+([^-]+)$/, (part, tail) => (EDITION_WORDS.test(tail) ? "" : part));
  return cleaned.trim() || String(title ?? "").trim();
}

function sameTitle(a, b) {
  const x = simple(cleanTitle(a));
  const y = simple(b);
  return Boolean(x && y) && (x === y || x.startsWith(y) || y.startsWith(x));
}

function simple(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "");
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
