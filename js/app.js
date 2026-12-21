// Album Shuffle: the page itself. Wires the views to the Spotify modules.

import { CONFIG } from "../config.js";
import * as auth from "./auth.js";
import { spotify, SpotifyError, sleep } from "./api.js";
import { cachedLibrary, fetchLibrary, LIBRARY_MAX_AGE_MS } from "./library.js";
import { eligibleAlbums, locateAlbum, shuffled, trackNumberInAlbum } from "./shuffle.js";
import { matchesQuery } from "./albums.js";
import * as player from "./player.js";
import {
  addAlbum,
  cachedPlaylists,
  createAlbumPlaylist,
  fetchMyPlaylists,
  fetchPlaylistAlbums,
  PLAYLIST_LIST_MAX_AGE_MS,
  removeAlbum,
  searchAlbums,
} from "./playlists.js";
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
  page: "player", // "player", "playlists" or "playlist"
  playlists: cachedPlaylists(), // { fetchedAt, playlists: [...] }
  playlistsLoading: false,
  playlistFilter: "",
  playlistAlbums: new Map(), // playlist id → { albums, fetchedAt }
  sourceLoading: false,
  detail: null, // the album playlist being edited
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
  route();
  setInterval(updateProgress, 1000);

  if (!state.playlists || Date.now() - state.playlists.fetchedAt > PLAYLIST_LIST_MAX_AGE_MS) loadPlaylists();
  if (currentSource().type === "playlist") loadSourceAlbums();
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
  $("source").addEventListener("change", (event) => {
    const value = event.target.value;
    if (value === "library") setSource({ type: "library" });
    else setSource({ type: "playlist", id: value, name: findPlaylist(value)?.name ?? "Playlist" });
  });

  // Album playlists
  window.addEventListener("hashchange", route);
  $("new-playlist-form").addEventListener("submit", (event) => {
    event.preventDefault();
    newPlaylist();
  });
  $("playlist-filter").addEventListener("input", (event) => {
    state.playlistFilter = event.target.value;
    renderPlaylists();
  });
  $("detail-shuffle").addEventListener("click", () => {
    const detail = state.detail;
    if (!detail) return;
    setSource({ type: "playlist", id: detail.id, name: detail.name }, { load: false });
    act(() => startShuffle($("detail-shuffle")));
  });
  $("album-search").addEventListener("input", (event) => {
    if (!state.detail) return;
    state.detail.query = event.target.value;
    state.detail.libraryShown = LIBRARY_PAGE;
    if (!state.detail.query.trim() && !state.detail.searching) {
      state.detail.results = null; // clearing the box clears old Spotify results too
      state.detail.resultsQuery = "";
    }
    renderAddAlbums();
  });
  $("album-search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    searchSpotify();
  });
  $("library-more").addEventListener("click", () => {
    if (!state.detail) return;
    state.detail.libraryShown += LIBRARY_PAGE;
    renderAddAlbums();
  });
  $("page-playlist").addEventListener("click", (event) => {
    const add = event.target.closest("[data-add-album]");
    if (add) addToPlaylist(add.dataset.addAlbum, add.dataset.from);
    const remove = event.target.closest("[data-remove-album]");
    if (remove) removeFromPlaylist(remove.dataset.removeAlbum);
  });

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
  $("tabs").hidden = name !== "main";
}

// ---------------------------------------------------------------- pages

// The address bar decides the page: #playlists for the list of album
// playlists, #playlist-<id> for one of them, anything else for the player.
function route() {
  if ($("view-main").hidden) return;
  const hash = window.location.hash.replace(/^#/, "");
  const page = hash === "playlists" ? "playlists" : hash.startsWith("playlist-") ? "playlist" : "player";
  const changed = state.page !== page;
  state.page = page;

  $("page-player").hidden = page !== "player";
  $("page-playlists").hidden = page !== "playlists";
  $("page-playlist").hidden = page !== "playlist";
  markCurrent($("tab-player"), page === "player");
  markCurrent($("tab-playlists"), page !== "player");

  if (page === "player") {
    render();
    startPolling();
  } else {
    stopPolling(); // no need to follow playback while the player is hidden
  }
  if (page === "playlists") {
    renderPlaylists();
    loadPlaylists();
  }
  if (page === "playlist") {
    const id = decodeURIComponent(hash.slice("playlist-".length));
    if (state.detail?.id !== id) openPlaylist(id);
    else renderDetail();
  }
  if (changed) window.scrollTo(0, 0);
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

async function startShuffle(button = $("shuffle-button")) {
  const source = currentSource();
  const label = button.textContent;
  stopPolling();
  try {
    if (source.type === "playlist") button.textContent = "Reading the playlist…";
    const albums = await albumsForSource(source, { fresh: true });
    if (albums.length === 0) {
      throw new Error(
        source.type === "playlist"
          ? `“${source.name}” has no albums yet. Add some under Album playlists, then shuffle.`
          : "There are no albums to shuffle. Save some albums in Spotify, then refresh your library.",
      );
    }
    await player.createShuffle(albums, {
      albumCount: state.settings.albumCount,
      deviceId: state.playback?.device?.id ?? state.deviceId,
      sourceName: source.type === "playlist" ? `“${source.name}”` : "your library",
      onStep: (text) => {
        button.textContent = text;
      },
    });
    expectPlayback({ albumIndex: 0, isPlaying: true });
    if (state.page !== "player") window.location.hash = "";
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  } finally {
    // The shuffle is saved before playback starts, so keep it even if playing failed.
    state.session = player.savedSession() ?? state.session;
    state.playback = null;
    button.textContent = label;
  }
}

// ---------------------------------------------------------------- what to shuffle

// Either your saved albums or one of your playlists.
function currentSource() {
  const source = state.settings.source;
  return source?.type === "playlist" && source.id ? source : { type: "library" };
}

function setSource(source, { load = true } = {}) {
  state.settings.source = source;
  saveSettings();
  render();
  if (load && source.type === "playlist") loadSourceAlbums();
}

async function albumsForSource(source, { fresh = false } = {}) {
  if (source.type !== "playlist") return eligibleAlbums(state.library?.albums ?? [], state.settings);
  const cached = state.playlistAlbums.get(source.id);
  if (!fresh && cached && Date.now() - cached.fetchedAt < 5 * 60_000) return cached.albums;
  try {
    const albums = await fetchPlaylistAlbums(source.id);
    state.playlistAlbums.set(source.id, { albums, fetchedAt: Date.now() });
    return albums;
  } catch (error) {
    if (error instanceof SpotifyError && error.status === 404) {
      state.settings.source = { type: "library" };
      saveSettings();
      throw new Error(`Couldn’t find the playlist “${source.name}”. It may have been deleted, so Album Shuffle switched back to your library.`);
    }
    throw error;
  }
}

// Reads the chosen playlist so the page can say how many albums it has.
async function loadSourceAlbums() {
  const source = currentSource();
  if (source.type !== "playlist") return;
  state.sourceLoading = true;
  renderLibraryLine();
  try {
    await albumsForSource(source);
  } catch (error) {
    handleError(error);
  } finally {
    state.sourceLoading = false;
    if (!$("view-main").hidden) render();
  }
}

function findPlaylist(id) {
  return state.playlists?.playlists.find((playlist) => playlist.id === id) ?? null;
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
  if (state.session && !$("view-main").hidden && state.page === "player") poll();
}

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

async function poll() {
  stopPolling();
  if (!state.session || document.hidden || state.page !== "player") return;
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
  if (!document.hidden && state.page === "player") pollTimer = setTimeout(poll, fresh ? nextPollDelay() : 1_500);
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
  if (!document.hidden && !state.busy && state.page === "player") {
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
  const source = currentSource();
  const library = state.library?.albums ?? [];
  const sourceAlbums = source.type === "playlist" ? state.playlistAlbums.get(source.id)?.albums ?? null : library;
  const count = library.length;

  if (source.type === "playlist") {
    $("start-title").textContent = `“${source.name}”, shuffled whole.`;
  } else {
    $("start-title").textContent =
      count === 0 ? "No saved albums yet." : `Your ${count} ${count === 1 ? "album" : "albums"}, shuffled whole.`;
  }
  const empty = source.type === "library" && count === 0;
  $("start-lede").hidden = empty;
  $("start-empty").hidden = !empty;

  const crateAlbums = sourceAlbums?.length ? sourceAlbums : library;
  const crateKey = `${source.id ?? "library"}:${state.library?.fetchedAt}:${crateAlbums.length}`;
  if (state.crateKey !== crateKey) {
    state.crateKey = crateKey;
    $("crate").innerHTML = shuffled(crateAlbums.filter((album) => album.thumb))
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

  $("now-position").textContent =
    `Album ${index + 1} of ${session.albums.length}` + (session.sourceName ? `, from ${session.sourceName}` : "");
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
  renderSourceSelect();
}

function renderSourceSelect() {
  const select = $("source");
  const source = currentSource();
  const playlists = [...(state.playlists?.playlists ?? [])];
  // Keep the chosen playlist in the list even before the list has loaded.
  if (source.type === "playlist" && !playlists.some((playlist) => playlist.id === source.id)) {
    playlists.unshift({ id: source.id, name: source.name });
  }
  const libraryCount = state.library?.albums.length ?? 0;
  const key = JSON.stringify([libraryCount, playlists.map((playlist) => [playlist.id, playlist.name])]);
  if (select.dataset.key !== key) {
    select.dataset.key = key;
    select.innerHTML =
      `<option value="library">Your library (${libraryCount} ${libraryCount === 1 ? "album" : "albums"})</option>` +
      (playlists.length
        ? `<optgroup label="Your playlists">${playlists
            .map((playlist) => `<option value="${escapeHtml(playlist.id)}">${escapeHtml(playlist.name)}</option>`)
            .join("")}</optgroup>`
        : "");
  }
  select.value = source.type === "playlist" ? source.id : "library";
}

// How many albums the next shuffle can pick from, or null while unknown.
function shuffleableCount() {
  const source = currentSource();
  if (source.type === "playlist") return state.playlistAlbums.get(source.id)?.albums.length ?? null;
  return eligibleAlbums(state.library?.albums ?? [], state.settings).length;
}

function renderLibraryLine() {
  const source = currentSource();
  const parts = [];

  if (source.type === "playlist") {
    const cached = state.playlistAlbums.get(source.id);
    if (cached) {
      const count = cached.albums.length;
      parts.push(`${count} ${count === 1 ? "album" : "albums"} in “${source.name}”.`);
    } else if (state.sourceLoading) {
      parts.push("Reading the playlist…");
    }
    $("edit-source").href = `#playlist-${encodeURIComponent(source.id)}`;
  } else {
    const albums = state.library?.albums ?? [];
    const eligible = eligibleAlbums(albums, state.settings).length;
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
  }

  $("library-text").textContent = parts.join(" ");
  $("refresh-library").hidden = state.libraryLoading || source.type === "playlist";
  $("edit-source").hidden = source.type !== "playlist";
  $("singles-field").hidden = source.type === "playlist";
  $("shuffle-button").disabled = state.busy || shuffleableCount() === 0;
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
  $("shuffle-button").disabled = busy || shuffleableCount() === 0;
  $("detail-shuffle").disabled = busy || !state.detail?.albums?.length;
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

// ---------------------------------------------------------------- album playlists

const LIBRARY_PAGE = 40; // saved albums shown at a time in the album finder

async function loadPlaylists() {
  if (state.playlistsLoading) return;
  state.playlistsLoading = true;
  renderPlaylists();
  try {
    state.playlists = await fetchMyPlaylists();
  } catch (error) {
    handleError(error);
  } finally {
    state.playlistsLoading = false;
    renderPlaylists();
    renderSourceSelect();
  }
}

function renderPlaylists() {
  const all = state.playlists?.playlists ?? null;
  const query = state.playlistFilter.trim().toLowerCase();
  const shown = (all ?? []).filter((playlist) => !query || playlist.name.toLowerCase().includes(query));

  let status = "";
  if (!all && state.playlistsLoading) status = "Loading your playlists…";
  else if (all && all.length === 0) status = "You don’t have any playlists yet. Name one above to make your first album playlist.";
  else if (all && shown.length === 0) status = "No playlists match that name.";
  $("playlists-status").textContent = status;
  $("playlist-filter-field").hidden = !all || all.length < 8;

  $("playlist-list").innerHTML = shown
    .map((playlist) => {
      const songs = playlist.songCount == null ? "" : `${playlist.songCount} ${playlist.songCount === 1 ? "song" : "songs"}`;
      return `<li>
        <a class="row row-link" href="#playlist-${encodeURIComponent(playlist.id)}">
          ${thumbHtml(playlist.thumb)}
          <span class="row-text">
            <span class="row-title">${escapeHtml(playlist.name)}</span>
            <span class="row-sub">${escapeHtml(songs)}</span>
          </span>
        </a>
      </li>`;
    })
    .join("");
}

async function newPlaylist() {
  const input = $("new-playlist-name");
  const name = input.value.trim();
  if (!name) {
    input.focus();
    return;
  }
  const button = $("new-playlist-button");
  button.disabled = true;
  try {
    hideBanner();
    const playlist = await createAlbumPlaylist(name);
    const others = (state.playlists?.playlists ?? []).filter((item) => item.id !== playlist.id);
    state.playlists = { fetchedAt: state.playlists?.fetchedAt ?? Date.now(), playlists: [playlist, ...others] };
    state.playlistAlbums.set(playlist.id, { albums: [], fetchedAt: Date.now() });
    input.value = "";
    renderSourceSelect();
    window.location.hash = `#playlist-${encodeURIComponent(playlist.id)}`;
  } catch (error) {
    handleError(error);
  } finally {
    button.disabled = false;
  }
}

async function openPlaylist(id) {
  const meta = findPlaylist(id);
  const known = state.playlistAlbums.get(id)?.albums ?? null;
  state.detail = {
    id,
    name: meta?.name ?? "",
    url: meta?.url ?? `https://open.spotify.com/playlist/${id}`,
    albums: known, // show what we know right away, then refresh
    error: null,
    query: "",
    results: null,
    resultsQuery: "",
    searching: false,
    libraryShown: LIBRARY_PAGE,
    pending: new Set(), // albums being added or removed
  };
  const detail = state.detail;
  $("album-search").value = "";
  renderDetail();

  try {
    const [albums, info] = await Promise.all([fetchPlaylistAlbums(id), meta ? null : spotify.playlist(id)]);
    if (state.detail !== detail) return;
    detail.albums = albums;
    if (info?.name) detail.name = info.name;
    state.playlistAlbums.set(id, { albums, fetchedAt: Date.now() });
  } catch (error) {
    if (state.detail !== detail) return;
    if (error instanceof SpotifyError && [403, 404].includes(error.status)) {
      detail.error = "Album Shuffle can’t open this playlist. It may have been deleted, or it may belong to someone else.";
    } else {
      handleError(error);
    }
  } finally {
    if (state.detail === detail) renderDetail();
  }
}

function renderDetail() {
  const detail = state.detail;
  if (!detail) return;
  const albums = detail.albums ?? [];

  $("detail-title").textContent = detail.name || "Album playlist";
  $("detail-meta").textContent =
    detail.error ?? (detail.albums ? `${albums.length} ${albums.length === 1 ? "album" : "albums"}` : "Reading the playlist…");
  $("detail-open").href = detail.url;
  $("detail-body").hidden = Boolean(detail.error);
  $("detail-shuffle").disabled = state.busy || albums.length === 0;
  $("detail-empty").hidden = !detail.albums || albums.length > 0;

  $("detail-albums").innerHTML = albums
    .map((album) => {
      const partial =
        album.totalTracks && album.tracks.length < album.totalTracks
          ? `, ${album.tracks.length} of ${album.totalTracks} songs`
          : "";
      const pending = detail.pending.has(album.id);
      const button = `<button type="button" class="pill" data-remove-album="${escapeHtml(album.id)}"
        aria-label="Remove ${escapeHtml(album.name)}"${pending ? " disabled" : ""}>${pending ? "Removing…" : "Remove"}</button>`;
      return albumRow(album, button, partial);
    })
    .join("");

  renderAddAlbums();
}

// The album finder: typing filters your saved albums right away; Search
// Spotify looks up albums you haven't saved.
function renderAddAlbums() {
  const detail = state.detail;
  if (!detail) return;
  const inPlaylist = new Set((detail.albums ?? []).map((album) => album.id));
  const ready = Boolean(detail.albums);

  const action = (album, from) => {
    if (detail.pending.has(album.id)) {
      return `<button type="button" class="pill" disabled>${inPlaylist.has(album.id) ? "Removing…" : "Adding…"}</button>`;
    }
    if (inPlaylist.has(album.id)) return `<span class="pill pill-done">Added</span>`;
    return `<button type="button" class="pill" data-add-album="${escapeHtml(album.id)}" data-from="${from}"
      aria-label="Add ${escapeHtml(album.name)}"${ready ? "" : " disabled"}>Add</button>`;
  };

  const showSearch = detail.searching || detail.results !== null;
  $("search-results-block").hidden = !showSearch;
  $("search-heading").textContent = detail.resultsQuery ? `From Spotify: “${detail.resultsQuery}”` : "From Spotify";
  $("search-status").textContent = detail.searching
    ? "Searching Spotify…"
    : detail.results && detail.results.length === 0
      ? "Spotify found no albums for that."
      : "";
  $("search-results").innerHTML = (detail.results ?? []).map((album) => albumRow(album, action(album, "search"))).join("");

  const matches = (state.library?.albums ?? []).filter((album) => matchesQuery(album, detail.query));
  const shown = matches.slice(0, detail.libraryShown);
  $("library-results-status").textContent =
    matches.length > 0 ? "" : detail.query.trim() ? "None of your saved albums match. Try Search Spotify." : "You have no saved albums.";
  $("library-results").innerHTML = shown.map((album) => albumRow(album, action(album, "library"))).join("");
  $("library-more").hidden = matches.length <= shown.length;
}

async function searchSpotify() {
  const detail = state.detail;
  const query = detail?.query.trim();
  if (!detail || !query) {
    $("album-search").focus();
    return;
  }
  detail.searching = true;
  detail.results = null;
  renderAddAlbums();
  try {
    hideBanner();
    const results = await searchAlbums(query);
    if (state.detail !== detail) return;
    detail.results = results;
    detail.resultsQuery = query;
  } catch (error) {
    handleError(error);
  } finally {
    detail.searching = false;
    if (state.detail === detail) renderAddAlbums();
  }
}

// Edits run one at a time, in the order you tap, so albums land in the
// playlist in that order.
let editQueue = Promise.resolve();

function queueEdit(albumId, task) {
  const detail = state.detail;
  if (!detail || detail.pending.has(albumId)) return;
  detail.pending.add(albumId);
  renderDetail();
  editQueue = editQueue.then(async () => {
    try {
      await task(detail);
    } catch (error) {
      handleError(error);
    } finally {
      detail.pending.delete(albumId);
      if (state.detail === detail) renderDetail();
    }
  });
}

function addToPlaylist(albumId, from) {
  const detail = state.detail;
  if (!detail?.albums) return;
  const pool = from === "search" ? detail.results ?? [] : state.library?.albums ?? [];
  const album = pool.find((item) => item.id === albumId);
  if (!album) return;
  hideBanner();
  queueEdit(albumId, async (target) => {
    const added = await addAlbum(target.id, album);
    target.albums = [...target.albums.filter((item) => item.id !== added.id), added];
    playlistChanged(target);
  });
}

function removeFromPlaylist(albumId) {
  const detail = state.detail;
  const album = detail?.albums?.find((item) => item.id === albumId);
  if (!album) return;
  hideBanner();
  queueEdit(albumId, async (target) => {
    await removeAlbum(target.id, album);
    target.albums = target.albums.filter((item) => item.id !== albumId);
    playlistChanged(target);
  });
}

function playlistChanged(detail) {
  state.playlistAlbums.set(detail.id, { albums: detail.albums, fetchedAt: Date.now() });
  const meta = findPlaylist(detail.id);
  if (meta) meta.songCount = detail.albums.reduce((total, album) => total + album.tracks.length, 0);
}

function albumRow(album, action, extra = "") {
  const sub = [album.artists.join(", "), album.year].filter(Boolean).join(", ") + extra;
  return `<li class="row">
    ${thumbHtml(album.thumb)}
    <span class="row-text">
      <span class="row-title">${escapeHtml(album.name)}</span>
      <span class="row-sub">${escapeHtml(sub)}</span>
    </span>
    ${action}
  </li>`;
}

function thumbHtml(url) {
  return url
    ? `<img class="row-thumb" src="${escapeHtml(url)}" alt="" width="48" height="48" loading="lazy" />`
    : `<span class="row-thumb"></span>`;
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

function markCurrent(element, current) {
  if (current) element.setAttribute("aria-current", "page");
  else element.removeAttribute("aria-current");
}

function prefersReducedMotion() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
