// Spotify sign-in using the Authorization Code flow with PKCE.
// Runs entirely in the browser: no server and no Client Secret needed.
// Docs: https://developer.spotify.com/personal/documentation/web-api/tutorials/user-authorization-with-pkce

import { CONFIG } from "../config.js";
import { store } from "./storage.js";

const AUTHORIZE_URL = "https://accounts.spotify.com/authorize";
const TOKEN_URL = "https://accounts.spotify.com/api/token";

export const SCOPES = [
  "user-library-read", // read your saved albums
  "playlist-read-private", // find DiscChanger's playing playlist and your playlists
  "playlist-modify-private", // write the shuffled albums into it
  "playlist-modify-public", // in case your account makes new playlists public
  "user-read-playback-state", // see what's playing and on which device
  "user-modify-playback-state", // play, pause, skip albums, turn off Spotify's shuffle
];

export class AuthError extends Error {
  constructor(message, { status = 0, code = null } = {}) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

export function isConfigured() {
  return typeof CONFIG.clientId === "string" && CONFIG.clientId.length > 10 && !CONFIG.clientId.startsWith("PASTE_");
}

// The address Spotify sends you back to after sign-in: this page itself,
// e.g. https://your-site.netlify.app/ or http://127.0.0.1:8000/
// It must be registered, character for character, in your Spotify app settings.
export function redirectUri() {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/index\.html$/, "");
  return url.toString();
}

export function isSignedIn() {
  return Boolean(store.get("token")?.refresh_token);
}

export async function signIn() {
  const verifier = randomString(64);
  const state = randomString(16);
  store.set("pkce", { verifier, state, redirectUri: redirectUri() });

  const params = new URLSearchParams({
    client_id: CONFIG.clientId,
    response_type: "code",
    redirect_uri: redirectUri(),
    scope: SCOPES.join(" "),
    code_challenge_method: "S256",
    code_challenge: await codeChallenge(verifier),
    state,
  });
  window.location.assign(`${AUTHORIZE_URL}?${params}`);
}

// Call once on page load. If Spotify just sent the user back here, this swaps
// the one-time code for tokens. Returns true when a sign-in was completed.
export async function completeSignInFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  const error = params.get("error");
  if (!code && !error) return false;

  // Remove ?code=… from the address bar so a reload doesn't reuse it.
  window.history.replaceState(null, "", redirectUri());

  const pending = store.get("pkce");
  store.remove("pkce");

  if (error) {
    throw new AuthError(
      error === "access_denied" ? "Spotify sign-in was cancelled." : `Spotify sign-in failed (${error}).`,
    );
  }
  if (!pending || pending.state !== params.get("state")) {
    throw new AuthError("That sign-in link was opened in a different window or has expired. Connect Spotify again.");
  }

  const data = await requestToken({
    grant_type: "authorization_code",
    code,
    redirect_uri: pending.redirectUri,
    client_id: CONFIG.clientId,
    code_verifier: pending.verifier,
  });
  saveToken(data);
  return true;
}

export async function getAccessToken() {
  const token = store.get("token");
  if (!token?.access_token) throw new AuthError("You’re signed out. Connect Spotify again.", { status: 401 });
  if (Date.now() < token.expires_at - 60_000) return token.access_token;
  return refreshAccessToken();
}

let refreshing = null;

// Access tokens last an hour. The refresh token gets a new one without
// sending the user back through Spotify's sign-in page.
export function refreshAccessToken() {
  if (!refreshing) {
    refreshing = (async () => {
      const current = store.get("token");
      if (!current?.refresh_token) throw new AuthError("You’re signed out. Connect Spotify again.", { status: 401 });
      try {
        const data = await requestToken({
          grant_type: "refresh_token",
          refresh_token: current.refresh_token,
          client_id: CONFIG.clientId,
        });
        return saveToken(data, current).access_token;
      } catch (error) {
        if (error instanceof AuthError && error.status >= 400 && error.status < 500) {
          store.remove("token");
          throw new AuthError("Your Spotify session ended. Connect Spotify again.", { status: 401 });
        }
        throw error;
      }
    })().finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

export function signOut() {
  // Keep shuffle settings; forget tokens, library, playlist and session.
  store.clear({ keep: ["settings"] });
}

async function requestToken(fields) {
  let response;
  try {
    response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    });
  } catch {
    throw new Error("Can’t reach Spotify. Check your connection and try again.");
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new AuthError(data.error_description || data.error || `Spotify sign-in failed (${response.status}).`, {
      status: response.status,
      code: data.error ?? null,
    });
  }
  return data;
}

function saveToken(data, previous = {}) {
  const token = {
    access_token: data.access_token,
    // Spotify may or may not send a new refresh token; keep the old one if not.
    refresh_token: data.refresh_token || previous.refresh_token,
    expires_at: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  };
  store.set("token", token);
  return token;
}

function randomString(length) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

async function codeChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
