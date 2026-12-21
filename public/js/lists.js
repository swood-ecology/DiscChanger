// Loads and saves your album playlists through your own site's /api/lists
// (the Netlify Function in netlify/functions/lists.mjs). The site checks
// your Spotify sign-in, so each person only sees their own lists.
//
// An album playlist looks like:
//   { id, name, createdAt, albums: [{ id, name, artists, year, image, thumb, url }] }

import { getAccessToken, refreshAccessToken } from "./auth.js";

const ENDPOINT = "api/lists"; // relative, so it also works if the site lives in a subfolder

export class ListsError extends Error {
  constructor(message, { status = 0, unavailable = false } = {}) {
    super(message);
    this.name = "ListsError";
    this.status = status;
    this.unavailable = unavailable; // true when the site has no /api/lists (e.g. a local test copy)
  }
}

// Another device saved since this one loaded. Carries what's saved now.
export class ListsConflict extends Error {
  constructor(lists, version) {
    super("Your album playlists were changed on another device.");
    this.name = "ListsConflict";
    this.lists = lists;
    this.version = version;
  }
}

export async function loadLists() {
  const { status, data } = await callSite(ENDPOINT, "GET");
  if (status !== 200) throw new ListsError(data?.error ?? `Couldn’t load your album playlists (${status}).`, { status });
  return {
    lists: Array.isArray(data.lists) ? data.lists : [],
    version: data.version ?? null,
    hadExclusions: Boolean(data.exclusions && Object.keys(data.exclusions).length), // saved by v3
  };
}

// Saves all lists. `version` is what the last load or save returned.
export async function saveLists(lists, version) {
  const { status, data } = await callSite(ENDPOINT, "PUT", { lists, version });
  if (status === 409) throw new ListsConflict(Array.isArray(data?.lists) ? data.lists : [], data?.version ?? null);
  if (status !== 200) throw new ListsError(data?.error ?? `Couldn’t save your album playlists (${status}).`, { status });
  return data.version ?? null;
}

export function newListId() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 16);
}

// Calls one of your site's /api endpoints with your Spotify sign-in.
export async function callSite(path, method, body) {
  for (let attempt = 0; ; attempt++) {
    const token = await getAccessToken();
    let response;
    try {
      response = await fetch(path, {
        method,
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ListsError("Can’t reach your DiscChanger site. Check your connection.");
    }

    // The Spotify token can expire between our check and the site's: refresh once.
    if (response.status === 401 && attempt === 0) {
      await refreshAccessToken();
      continue;
    }

    const data = await response.json().catch(() => null);
    if (!data && !response.ok) {
      throw new ListsError(
        "DiscChanger playlists are saved by your Netlify site, so they only work at your site’s web address, not on a copy running on this computer.",
        { status: response.status, unavailable: true },
      );
    }
    return { status: response.status, data };
  }
}
