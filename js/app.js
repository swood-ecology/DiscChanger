// Album Shuffle: the page itself. Wires the views to the Spotify modules.

import { CONFIG } from "../config.js";
import * as auth from "./auth.js";
import { spotify, SpotifyError, sleep } from "./api.js";
import { cachedLibrary, fetchLibrary, LIBRARY_MAX_AGE_MS } from "./library.js";
import { eligibleAlbums, locateAlbum, shuffled, trackNumberInAlbum } from "./shuffle.js";
import * as player from "./player.js";
import { store } from "./storage.js";
import { albumTint } from "./tint.js";

// How often to check what Spotify is playing while this page is visible.
// Each check is one request, and Spotify limits requests on Personal-tier apps.
const POLL_MS = 15_000;

const $ = (id) => document.getElementById(id);

const state = {
  library: null,
  libraryLoading: false,
  session: null,
  playback: null, // last answer from GET /me/player (null when nothing is playing)
  playbackReadAt: 0,
  busy: false,
  pausedUntil: 0, // set when Spotify's quota is used up
  expect: null, // what the last command should lead to, until Spotify catches up
  settings: { albumCount: 25, includeSingles: true, ...store.get("settings", {}) },
  deviceId: store.get("deviceId"),
  tintUrl: null,
  crateKey: null,
};

// ---------------------------------------------------------------- start up

boot();

async function boot() {
  document.querySelectorAll("[data-redirect-uri]").forEach((element) => {
    element.textContent = auth.redirectUri();
  });
  document.querySelectorAll("[data-playlist-name]").forEach((element) => {
    element.textContent = `“${CONFIG.playlistName}”`;
  });
  bindEvents();

  if (!auth.isConfigured()) return showView("setup");

  try {
    await auth.completeSignInFromUrl();
  } catch (error) {
    showBanner(describeError(error));
  }
  if (!auth.isSignedIn()) return showView("signin");

  state.session = player.savedSession();
  state.library = cachedLibrary();

  if (!state.library) {
    showView("loading");
    const loaded = await loadLibrary();
    if (!loaded) return;
  } else if (Date.now() - state.library.fetchedAt > LIBRARY_MAX_AGE_MS) {
    loadLibrary(); // refresh quietly in the background
  }

  showView("main");
  render();
  startPolling();
  setInterval(updateProgress, 1000);
}

function bindEvents() {
  $("sign-in").addEventListener("click", () => auth.signIn());
  $("sign-out").addEventListener("click", () => {
    auth.signOut();
    window.location.assign(auth.redirectUri());
  });

  $("banner-close").addEventListener("click", hideBanner);
  $("banner-action").addEventListener("click", () => {
    const action = bannerAction;
    hideBanner();
    action?.();
  });

  $("shuffle-button").addEventListener("click", () => act(startShuffle));
  $("play-pause").addEventListener("click", () => act(togglePlay));
  $("prev-album").addEventListener("click", () => act(() => goToAlbum((state.session?.current ?? 0) - 1)));
  $("next-album").addEventListener("click", () => act(() => goToAlbum((state.session?.current ?? 0) + 1)));
  $("prev-track").addEventListener("click", () => act(() => skipTrack(-1)));
  $("next-track").addEventListener("click", () => act(() => skipTrack(1)));
  $("fix-shuffle").addEventListener("click", () =>
    act(async () => {
      await spotify.setShuffle(false, state.playback?.device?.id);
      if (state.playback) state.playback.shuffle_state = false;
    }),
  );
  $("queue-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-album-index]");
    if (button) act(() => goToAlbum(Number(button.dataset.albumIndex)));
  });

  $("album-count").addEventListener("change", (event) => {
    state.settings.albumCount = Number(event.target.value);
    saveSettings();
  });
  $("include-singles").addEventListener("change", (event) => {
    state.settings.includeSingles = event.target.checked;
    saveSettings();
  });
  $("refresh-library").addEventListener("click", () => loadLibrary());

  $("device-button").addEventListener("click", openDevices);
  $("device-refresh").addEventListener("click", loadDevices);
  $("device-close").addEventListener("click", () => $("device-dialog").close());
  $("device-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-device-id]");
    if (button) act(() => chooseDevice(button.dataset.deviceId));
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopPolling();
    else startPolling();
  });
}

function showView(name) {
  for (const view of ["setup", "signin", "loading", "main"]) {
    $(`view-${view}`).hidden = view !== name;
  }
  $("account").hidden = name !== "main";
}

// ---------------------------------------------------------------- library

async function loadLibrary() {
  state.libraryLoading = true;
  renderLibraryLine();
  try {
    state.library = await fetchLibrary((done, total) => {
      $("loading-text").textContent = total
        ? `Read ${done} of ${total} albums…`
        : "Getting your saved albums from Spotify…";
      $("loading-meter").style.width = total ? `${Math.round((done / total) * 100)}%` : "0%";
    });
    return true;
  } catch (error) {
    handleError(error, state.library ? undefined : { label: "Try again", run: () => window.location.reload() });
    return false;
  } finally {
    state.libraryLoading = false;
    if (!$("view-main").hidden) render();
  }
}

// ---------------------------------------------------------------- actions

// Runs one user action at a time, reports any error, then checks what
// Spotify is playing so the page catches up.
async function act(action) {
  if (state.busy) return;
  state.busy = true;
  renderBusy();
  let succeeded = false;
  try {
    hideBanner();
    await action();
    succeeded = true;
  } catch (error) {
    handleError(error);
  } finally {
    state.busy = false;
    renderBusy();
    if (!$("view-main").hidden) render();
  }
  if (succeeded) refreshSoon();
  else startPolling();
}

// Spotify applies commands after a short delay, so a read straight after one
// can still show the old state. Until the read matches, it's ignored.
function expectPlayback(expectation) {
  state.expect = { ...expectation, until: Date.now() + 5_000 };
}

async function startShuffle() {
  const albums = eligibleAlbums(state.library?.albums ?? [], state.settings);
  const button = $("shuffle-button");
  stopPolling();
  try {
    await player.createShuffle(albums, {
      albumCount: state.settings.albumCount,
      deviceId: state.playback?.device?.id ?? state.deviceId,
      onStep: (text) => {
        button.textContent = text;
      },
    });
    expectPlayback({ albumIndex: 0, isPlaying: true });
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  } finally {
    // The shuffle is saved before playback starts, so keep it even if playing failed.
    state.session = player.savedSession() ?? state.session;
    state.playback = null;
    button.textContent = "Shuffle albums";
  }
}

async function togglePlay() {
  const playback = state.playback;
  const ours = player.isPlayingShuffle(playback, state.session);
  const deviceId = playback?.device?.id ?? state.deviceId;

  if (ours && playback.is_playing) {
    await spotify.pause(deviceId);
    playback.is_playing = false; // show it right away; the next read confirms it
    expectPlayback({ isPlaying: false });
  } else if (ours && playback.item) {
    await player.resume(deviceId);
    playback.is_playing = true;
    expectPlayback({ isPlaying: true });
  } else {
    // Something else is playing, or nothing is: start the current album from the top.
    const index = state.session.current ?? 0;
    await player.playAlbum(state.session, index, deviceId);
    expectPlayback({ albumIndex: index, isPlaying: true });
  }
}

async function goToAlbum(index) {
  const session = state.session;
  if (!session || index < 0 || index >= session.albums.length) return;
  await player.playAlbum(session, index, state.playback?.device?.id ?? state.deviceId);
  expectPlayback({ albumIndex: index, isPlaying: true });
}

// Next or previous song. Inside the shuffle these just move along the
// playlist, so skipping past an album's last song starts the next album.
// Like the Spotify app, "previous" restarts the song if it's been playing
// for a few seconds.
async function skipTrack(direction) {
  const playback = state.playback;
  const deviceId = playback?.device?.id ?? state.deviceId;
  const before = { uri: playback?.item?.uri, progressMs: currentProgressMs() };
  if (direction > 0) await spotify.next(deviceId);
  else await spotify.previous(deviceId);
  expectPlayback({ changedFrom: before });
}

async function chooseDevice(deviceId) {
  state.deviceId = deviceId;
  store.set("deviceId", deviceId);
  if (state.playback?.is_playing) await spotify.transfer(deviceId, true);
  $("device-dialog").close();
}

function saveSettings() {
  store.set("settings", state.settings);
  renderLibraryLine();
}

// ---------------------------------------------------------------- playback state

let pollTimer = null;

function startPolling() {
  stopPolling();
  if (state.session && !$("view-main").hidden) poll();
}

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

async function poll() {
  stopPolling();
  if (!state.session || document.hidden) return;
  if (Date.now() < state.pausedUntil) {
    pollTimer = setTimeout(poll, state.pausedUntil - Date.now());
    return;
  }
  if (state.busy) {
    pollTimer = setTimeout(poll, 2_000);
    return;
  }
  let fresh = true;
  try {
    fresh = await readPlayback();
  } catch (error) {
    // Background reads stay quiet unless the problem needs the user.
    const needsUser =
      error instanceof auth.AuthError || (error instanceof SpotifyError && error.reason === "QUOTA_EXCEEDED");
    if (needsUser) return handleError(error);
    console.warn("Couldn’t read playback:", error);
  }
  if (!document.hidden) pollTimer = setTimeout(poll, fresh ? nextPollDelay() : 1_500);
}

// Check again soon after the current track should end, so the page follows
// along without checking every few seconds.
function nextPollDelay() {
  const playback = state.playback;
  if (playback?.is_playing && playback.item?.duration_ms) {
    const remaining = playback.item.duration_ms - playback.progress_ms;
    return Math.min(POLL_MS, Math.max(2_000, remaining + 1_000));
  }
  return POLL_MS;
}

// Returns false when the answer is older than the last command.
async function readPlayback() {
  const playback = await spotify.playbackState();

  const expected = state.expect;
  if (expected && Date.now() < expected.until) {
    const index = player.isPlayingShuffle(playback, state.session) ? locateAlbum(state.session, playback.item) : -1;
    const changed =
      !expected.changedFrom ||
      playback?.item?.uri !== expected.changedFrom.uri ||
      (playback?.progress_ms ?? 0) < expected.changedFrom.progressMs - 1_500;
    const matches =
      changed &&
      (expected.albumIndex === undefined || index === expected.albumIndex) &&
      (expected.isPlaying === undefined || Boolean(playback?.is_playing) === expected.isPlaying);
    if (!matches) return false;
  }
  state.expect = null;

  state.playback = playback;
  state.playbackReadAt = Date.now();

  if (player.isPlayingShuffle(playback, state.session)) {
    const index = locateAlbum(state.session, playback.item);
    if (index !== -1 && index !== state.session.current) {
      state.session.current = index;
      player.saveSession(state.session);
    }
  }
  if (playback?.device?.id && playback.device.id !== state.deviceId) {
    state.deviceId = playback.device.id;
    store.set("deviceId", state.deviceId);
  }
  if (!$("view-main").hidden) render();
  return true;
}

async function refreshSoon() {
  stopPolling();
  for (let attempt = 0; attempt < 4; attempt++) {
    await sleep(900);
    if (state.busy) return; // another command started; it will refresh when done
    const fresh = await readPlayback().catch((error) => {
      console.warn("Couldn’t read playback:", error);
      return true;
    });
    if (fresh) break;
  }
  if (!document.hidden && !state.busy) {
    stopPolling();
    pollTimer = setTimeout(poll, nextPollDelay());
  }
}

// ---------------------------------------------------------------- devices

async function openDevices() {
  const dialog = $("device-dialog");
  if (!dialog.open) dialog.showModal();
  await loadDevices();
}

async function loadDevices() {
  const list = $("device-list");
  list.innerHTML = `<li class="device-status">Looking for devices…</li>`;
  $("device-empty").hidden = true;
  try {
    const devices = await player.listDevices();
    $("device-empty").hidden = devices.length > 0;
    list.innerHTML = devices
      .map((device) => {
        const detail = device.is_restricted
          ? "Can’t be controlled from here"
          : device.is_active
            ? `${device.type}, playing now`
            : device.type;
        return `<li>
          <button type="button" class="device${device.is_active ? " is-active" : ""}" data-device-id="${escapeHtml(device.id)}" ${device.is_restricted ? "disabled" : ""}>
            <span class="device-name">${escapeHtml(device.name)}</span>
            <span class="device-detail">${escapeHtml(detail)}</span>
          </button>
        </li>`;
      })
      .join("");
  } catch (error) {
    list.innerHTML = "";
    $("device-dialog").close();
    handleError(error);
  }
}

// ---------------------------------------------------------------- rendering

function render() {
  const hasSession = Boolean(state.session);
  $("start").hidden = hasSession;
  $("player").hidden = !hasSession;
  $("shuffle-panel").classList.toggle("is-first", !hasSession);
  $("shuffle-heading").hidden = !hasSession;

  if (hasSession) {
    renderNow();
    renderQueue();
  } else {
    renderStart();
    applyTint(null);
  }
  renderSettings();
  renderLibraryLine();
  renderDeviceButton();
  renderBusy();
}

function renderStart() {
  const albums = state.library?.albums ?? [];
  const count = albums.length;

  $("start-title").textContent =
    count === 0 ? "No saved albums yet." : `Your ${count} ${count === 1 ? "album" : "albums"}, shuffled whole.`;
  $("start-lede").hidden = count === 0;
  $("start-empty").hidden = count !== 0;

  const crateKey = `${state.library?.fetchedAt}:${count}`;
  if (state.crateKey !== crateKey) {
    state.crateKey = crateKey;
    $("crate").innerHTML = shuffled(albums.filter((album) => album.thumb))
      .slice(0, 6)
      .map((album) => `<img src="${escapeHtml(album.thumb)}" alt="" width="150" height="150" />`)
      .join("");
  }
}

function renderNow() {
  const session = state.session;
  if (!session) return;
  const playback = state.playback;
  const ours = player.isPlayingShuffle(playback, session);
  const index = Math.min(Math.max(session.current ?? 0, 0), session.albums.length - 1);
  const album = session.albums[index];

  $("now-position").textContent = `Album ${index + 1} of ${session.albums.length}`;
  $("now-title").textContent = album.name;
  $("now-artist").textContent = album.artists.join(", ");
  $("now-year").textContent = album.year;
  $("now-open").href = album.url ?? "https://open.spotify.com";

  const cover = $("now-cover");
  if (cover.dataset.src !== (album.image ?? "")) {
    cover.dataset.src = album.image ?? "";
    if (album.image) cover.src = album.image;
    else cover.removeAttribute("src");
    cover.alt = `Cover of ${album.name}`;
  }
  applyTint(album.thumb ?? album.image);

  const playing = Boolean(ours && playback?.is_playing);
  $("deck").classList.toggle("is-playing", playing);

  const track = $("now-track");
  const trackCount = $("now-track-count");
  const showTrack = Boolean(ours && playback?.item);
  $("track").classList.toggle("is-message", !showTrack);
  if (showTrack) {
    track.textContent = playback.item.name;
    const number = trackNumberInAlbum(session, index, playback.item);
    trackCount.textContent = number ? `Track ${number} of ${album.length}` : "";
  } else if (playback?.is_playing) {
    track.textContent = "Spotify is playing something else. Press play to go back to this album.";
    trackCount.textContent = "";
  } else {
    track.textContent = "Press play to start this album from the first track.";
    trackCount.textContent = "";
  }
  updateProgress();

  const playButton = $("play-pause");
  playButton.setAttribute("aria-label", playing ? "Pause" : "Play");
  playButton.title = playing ? "Pause" : "Play";
  // SVG elements have no .hidden property, so set the attribute directly.
  $("icon-play").toggleAttribute("hidden", playing);
  $("icon-pause").toggleAttribute("hidden", !playing);

  $("shuffle-hint").hidden = !(ours && playback?.shuffle_state);
}

function renderQueue() {
  const session = state.session;
  const list = $("queue-list");
  const current = session.current ?? 0;
  const key = `${session.createdAt}:${current}`;
  if (list.dataset.key === key) return;
  list.dataset.key = key;

  list.innerHTML = session.albums
    .map((album, i) => {
      const status = i < current ? "is-past" : i === current ? "is-current" : "";
      const thumb = album.thumb
        ? `<img class="queue-thumb" src="${escapeHtml(album.thumb)}" alt="" width="48" height="48" loading="lazy" />`
        : `<span class="queue-thumb"></span>`;
      const label = `Play ${album.name} by ${album.artists.join(", ")}`;
      return `<li class="${status}">
        <button type="button" class="queue-item" data-album-index="${i}" aria-label="${escapeHtml(label)}"${i === current ? ' aria-current="true"' : ""}>
          <span class="queue-num">${i + 1}</span>
          ${thumb}
          <span class="queue-text">
            <span class="queue-title">${escapeHtml(album.name)}</span>
            <span class="queue-artist">${escapeHtml(album.artists.join(", "))}</span>
          </span>
          ${i === current ? '<span class="queue-now">Now</span>' : ""}
        </button>
      </li>`;
    })
    .join("");

  // On wide screens the list scrolls on its own: keep the current album in view.
  if (window.matchMedia("(min-width: 920px)").matches) {
    list.querySelector(".is-current")?.scrollIntoView({ block: "nearest" });
  }
}

function renderSettings() {
  $("album-count").value = String(state.settings.albumCount);
  $("include-singles").checked = state.settings.includeSingles;
}

function renderLibraryLine() {
  const albums = state.library?.albums ?? [];
  const eligible = eligibleAlbums(albums, state.settings).length;
  const parts = [];
  if (state.libraryLoading) {
    parts.push("Updating your library…");
  } else if (state.library) {
    parts.push(
      eligible === albums.length
        ? `${albums.length} ${albums.length === 1 ? "album" : "albums"} in your library.`
        : `Shuffling from ${eligible} of your ${albums.length} saved albums.`,
    );
    parts.push(`Updated ${timeAgo(state.library.fetchedAt)}.`);
  }
  $("library-text").textContent = parts.join(" ");
  $("refresh-library").hidden = state.libraryLoading;
  $("shuffle-button").disabled = state.busy || eligible === 0;
}

function renderDeviceButton() {
  const name = state.playback?.device?.name;
  const button = $("device-button");
  button.textContent = name ?? "Choose a device";
  button.setAttribute("aria-label", name ? `Playing on ${name}. Choose a device` : "Choose a device");
}

function renderBusy() {
  const busy = state.busy;
  const session = state.session;
  const current = session?.current ?? 0;
  // Song skipping only makes sense while Spotify is playing this shuffle.
  const inShuffle = Boolean(state.playback?.item && player.isPlayingShuffle(state.playback, session));
  $("play-pause").disabled = busy;
  $("prev-album").disabled = busy || current <= 0;
  $("next-album").disabled = busy || !session || current >= session.albums.length - 1;
  $("prev-track").disabled = busy || !inShuffle;
  $("next-track").disabled = busy || !inShuffle;
  $("shuffle-button").disabled = busy || eligibleAlbums(state.library?.albums ?? [], state.settings).length === 0;
  $("main").setAttribute("aria-busy", String(busy));
}

// Where the current song is now, counting time since the last read.
function currentProgressMs() {
  const playback = state.playback;
  if (!playback?.item) return 0;
  return (playback.progress_ms ?? 0) + (playback.is_playing ? Date.now() - state.playbackReadAt : 0);
}

function updateProgress() {
  const playback = state.playback;
  const fill = $("now-progress");
  if (!playback?.item?.duration_ms || !player.isPlayingShuffle(playback, state.session)) {
    fill.style.width = "0%";
    return;
  }
  fill.style.width = `${Math.min(100, (currentProgressMs() / playback.item.duration_ms) * 100)}%`;
}

async function applyTint(url) {
  if (state.tintUrl === url) return;
  state.tintUrl = url;
  const rgb = url ? await albumTint(url) : null;
  if (state.tintUrl !== url) return; // the album changed while the image loaded
  if (rgb) document.documentElement.style.setProperty("--album-rgb", rgb.join(" "));
  else document.documentElement.style.removeProperty("--album-rgb");
}

// ---------------------------------------------------------------- messages

let bannerAction = null;

function showBanner(message, action) {
  $("banner-text").textContent = message;
  const button = $("banner-action");
  bannerAction = action?.run ?? null;
  button.hidden = !action;
  if (action) button.textContent = action.label;
  $("banner").hidden = false;
}

function hideBanner() {
  $("banner").hidden = true;
  bannerAction = null;
}

function handleError(error, action) {
  console.error(error);

  if (error instanceof auth.AuthError && error.status === 401) {
    stopPolling();
    auth.signOut();
    state.session = null;
    state.library = null;
    showView("signin");
    showBanner(error.message);
    return;
  }
  if (error instanceof SpotifyError && error.reason === "QUOTA_EXCEEDED") {
    state.pausedUntil = Date.now() + (error.retryAfter ?? 600) * 1000;
  }
  if (error instanceof player.NoDeviceError) {
    showBanner(error.message, { label: "Choose a device", run: openDevices });
    return;
  }
  showBanner(describeError(error), action);
}

function describeError(error) {
  if (error instanceof SpotifyError && error.status) {
    if (error.status === 429 && error.reason === "QUOTA_EXCEEDED") {
      return "Spotify has paused requests from this app for a while. Music already playing in Spotify keeps going. Try the controls again later.";
    }
    if (error.status === 429) return "Spotify is getting too many requests from this app. Wait a minute, then try again.";
    if (error.status === 403) {
      return `Spotify refused that request. Playback controls need Spotify Premium, and your Spotify account must own this app or be added under User Management in its settings. Spotify said: “${error.message}”`;
    }
    return `Spotify returned an error: “${error.message}”`;
  }
  return error?.message || "Something went wrong. Try again.";
}

// ---------------------------------------------------------------- helpers

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function timeAgo(timestamp) {
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const steps = [
    [60, "second"],
    [60, "minute"],
    [24, "hour"],
    [7, "day"],
    [Infinity, "week"],
  ];
  let value = seconds;
  for (const [size, unit] of steps) {
    if (Math.abs(value) < size) return unit === "second" ? "just now" : format.format(Math.round(value), unit);
    value /= size;
  }
  return "";
}

function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
