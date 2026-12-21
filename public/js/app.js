// DiscChanger: the page itself. Wires the views to the Spotify modules.

import { CONFIG } from "../config.js";
import * as auth from "./auth.js";
import { isNotRegistered, spotify, SpotifyError, sleep } from "./api.js";
import {
  albumsWithTracks,
  cachedLibrary,
  fetchLibrary,
  LIBRARY_MAX_AGE_MS,
  searchSpotifyAlbums,
} from "./library.js";
import { fetchMyPlaylists, fetchPlaylistAlbums } from "./spotifyPlaylists.js";
import { cachedGenres, findGenres, GenreLookupError, genresInLibrary } from "./genres.js";
import { eligibleAlbums, locateAlbum, shuffled, trackNumberInAlbum } from "./shuffle.js";
import { listAlbum, matchesQuery } from "./albums.js";
import * as player from "./player.js";
import { ListsConflict, ListsError, loadLists, newListId, saveLists } from "./lists.js";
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
  lists: null, // your album playlists, once loaded
  listsVersion: null, // what the site last said is saved
  listsLoading: false,
  listsError: null, // why they couldn't be loaded
  listsDirty: false, // changed here but not saved yet
  listsSaving: false,
  listsSaveFailed: false,
  listFilter: "",
  detail: null, // the DiscChanger playlist open on its page
  pickerKind: null, // what the "Shuffle from" menu shows: library, genre, list or spotify
  genres: null, // [{ genre, albumIds }] for your library
  genreIndex: cachedGenres(), // genres found so far, by album
  genresLoading: false, // looking up genres
  genreProgress: null, // { done, total } while looking up
  genresChecked: false, // genres have been looked up (or tried) since the app opened
  genreGate: false, // showing the "Finding genres" screen (first time only)
  spotifyPlaylists: null, // your Spotify playlists
  spotifyPlaylistsLoading: false,
  spotifyPlaylistsError: null,
  spotifyAlbums: new Map(), // Spotify playlist id → { albums, fetchedAt }
  spotifyDetail: null, // the Spotify playlist open on its page
  pendingPlay: 0, // when playback failed because Spotify was asleep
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

  // Clear what older versions saved and nothing uses any more: MusicBrainz
  // genres (v2.1–v2.4) and remembered left-out albums (v3).
  ["genres.v2", "mbGenreList.v1", "albumGenres.v1", "mbArtistGenres.v1", "exclusions"].forEach((key) => store.remove(key));
  refreshGenreList();

  // Find genres up front. The first time, that's a screen with a progress
  // bar (it closes by itself if another device already found them); after
  // that, only newly saved albums, with a small bar on the main page.
  const firstTime = state.library.albums.length > 0 && !state.library.albums.some((album) => state.genreIndex.albums[album.id]);
  if (firstTime) {
    openGenreGate();
  } else {
    showView("main");
    route();
  }
  setInterval(updateProgress, 1000);
  loadAlbumLists();
  loadGenres({ quiet: true });

  const source = currentSource();
  if (source.type === "spotify") {
    loadSpotifyPlaylists();
    loadSpotifyAlbums(source.id).catch(() => {});
  }
}

function bindEvents() {
  $("sign-in").addEventListener("click", () => auth.signIn());
  $("sign-out").addEventListener("click", signOutAndReload);

  $("banner-close").addEventListener("click", hideBanner);
  $("loading-skip").addEventListener("click", () => {
    closeGenreGate();
  });
  $("banner-action").addEventListener("click", () => {
    const action = bannerAction;
    hideBanner();
    action?.();
  });

  $("shuffle-button").addEventListener("click", () =>
    act(() => {
      syncSourceFromMenu();
      return startShuffle();
    }),
  );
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
    const exclude = event.target.closest("[data-exclude-index]");
    if (exclude) return act(() => excludeAlbum(Number(exclude.dataset.excludeIndex)));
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
  $("source-kind").addEventListener("change", (event) => chooseKind(event.target.value));
  $("source-item").addEventListener("change", (event) => chooseItem(state.pickerKind, event.target.value));

  $("device-button").addEventListener("click", openDevices);
  $("device-refresh").addEventListener("click", loadDevices);
  $("device-close").addEventListener("click", () => $("device-dialog").close());
  $("device-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-device-id]");
    if (button) act(() => chooseDevice(button.dataset.deviceId));
  });

  // Album playlists
  window.addEventListener("hashchange", route);
  $("new-list-form").addEventListener("submit", (event) => {
    event.preventDefault();
    newList();
  });
  $("list-filter").addEventListener("input", (event) => {
    state.listFilter = event.target.value;
    renderLists();
  });
  $("detail-shuffle").addEventListener("click", () => {
    if (!state.detail) return;
    setSource({ type: "list", id: state.detail.id });
    act(() => startShuffle($("detail-shuffle")));
  });
  $("rename-button").addEventListener("click", () => {
    const list = findList(state.detail?.id);
    if (!list) return;
    state.detail.renaming = true;
    $("rename-input").value = list.name;
    renderDetail();
    $("rename-input").focus();
  });
  $("rename-form").addEventListener("submit", (event) => {
    event.preventDefault();
    renameList($("rename-input").value);
  });
  $("rename-cancel").addEventListener("click", () => {
    state.detail.renaming = false;
    renderDetail();
  });
  $("delete-button").addEventListener("click", () => {
    state.detail.confirmingDelete = true;
    renderDetail();
    $("delete-no").focus();
  });
  $("delete-no").addEventListener("click", () => {
    state.detail.confirmingDelete = false;
    renderDetail();
  });
  $("delete-yes").addEventListener("click", deleteList);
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
    if (add) addToList(add.dataset.addAlbum, add.dataset.from);
    const remove = event.target.closest("[data-remove-album]");
    if (remove) removeFromList(remove.dataset.removeAlbum);
  });
  $("spotify-shuffle").addEventListener("click", () => {
    const playlist = findSpotifyPlaylist(state.spotifyDetail?.id);
    if (!playlist) return; // the button stays disabled until the playlist list has loaded
    setSource({ type: "spotify", id: playlist.id, name: playlist.name });
    act(() => startShuffle($("spotify-shuffle")));
  });
  $("spotify-copy").addEventListener("click", copySpotifyPlaylist);

  // Don't lose an edit that hasn't reached the site yet.
  window.addEventListener("beforeunload", (event) => {
    if (state.listsDirty || state.listsSaving) {
      saveAlbumLists();
      event.preventDefault();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return stopPolling();
    startPolling();
    resumeAfterWake();
  });
  window.addEventListener("focus", resumeAfterWake);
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
  let page = "player";
  if (hash === "playlists") page = "playlists";
  else if (hash.startsWith("playlist-")) page = "playlist";
  else if (hash.startsWith("spotify-")) page = "spotify";
  const changed = state.page !== page;
  state.page = page;

  $("page-player").hidden = page !== "player";
  $("page-playlists").hidden = page !== "playlists";
  $("page-playlist").hidden = page !== "playlist";
  $("page-spotify").hidden = page !== "spotify";
  markCurrent($("tab-player"), page === "player");
  markCurrent($("tab-playlists"), page !== "player");

  if (page === "player") {
    render();
    startPolling();
  } else {
    stopPolling(); // no need to follow playback while the player is hidden
  }
  if (page === "playlists") {
    renderLists();
    if (!state.spotifyPlaylists) loadSpotifyPlaylists();
  }
  if (page === "playlist") openList(decodeURIComponent(hash.slice("playlist-".length)));
  if (page === "spotify") openSpotifyPlaylist(decodeURIComponent(hash.slice("spotify-".length)));
  if (page !== "player" && !state.lists && !state.listsLoading) loadAlbumLists();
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
    refreshGenreList();
    if (currentSource().type === "genre") loadGenres(); // look up any newly saved albums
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
    if (source.type !== "library") button.textContent = "Getting the albums ready…";
    const albums = await albumsForSource(source, (done, total) => {
      button.textContent = `Getting the albums ready (${done} of ${total})…`;
    });
    if (albums.length === 0) throw new Error(emptySourceMessage(source));
    await player.createShuffle(albums, {
      // Playlists always play all their albums; the setting is for your library.
      albumCount: source.type === "list" || source.type === "spotify" ? 0 : state.settings.albumCount,
      deviceId: state.playback?.device?.id ?? state.deviceId,
      sourceName: sourceLabel(source),
      source,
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

// When Spotify was asleep: once you've opened it and come back, start playing.
async function resumeAfterWake() {
  if (!state.pendingPlay || state.busy || !state.session || document.hidden) return;
  if (Date.now() - state.pendingPlay > 10 * 60 * 1000) {
    state.pendingPlay = 0;
    return;
  }
  state.pendingPlay = 0;
  await act(async () => {
    const playback = await spotify.playbackState().catch(() => null);
    if (player.isPlayingShuffle(playback, state.session) && playback.is_playing) {
      // You pressed play in Spotify already: just make sure albums stay whole.
      if (playback.shuffle_state) await spotify.setShuffle(false, playback.device?.id).catch(() => {});
      return;
    }
    const index = state.session.current ?? 0;
    await player.playAlbum(state.session, index, state.deviceId);
    expectPlayback({ albumIndex: index, isPlaying: true });
  });
}

// ---------------------------------------------------------------- what to shuffle

// Your library, one genre of it, a DiscChanger playlist or a Spotify playlist:
//   { type: "library" } · { type: "genre", genre } · { type: "list", id } · { type: "spotify", id, name }
function currentSource() {
  const source = state.settings.source;
  if (source?.type === "list" && source.id && (!state.lists || findList(source.id))) return source;
  if (source?.type === "genre" && source.genre) return source;
  if (source?.type === "spotify" && source.id) return source;
  return { type: "library" };
}

function setSource(source) {
  state.settings.source = source;
  state.pickerKind = source.type;
  saveSettings();
  render();
  if (source.type === "spotify") loadSpotifyAlbums(source.id).catch(() => {}); // errors are shown already
}

// Shown in the player: "Album 3 of 12, from …"
function sourceLabel(source) {
  if (source.type === "genre") return `your “${source.genre}” albums`;
  if (source.type === "list") return `“${findList(source.id)?.name ?? "DiscChanger playlist"}”`;
  if (source.type === "spotify") return `“${source.name}”`;
  return "your library";
}

function emptySourceMessage(source) {
  if (source.type === "genre") return `None of your saved albums are “${source.genre}”.`;
  if (source.type === "list") return "That DiscChanger playlist has no albums yet. Add some on its page, then shuffle.";
  if (source.type === "spotify") return "That Spotify playlist has no songs DiscChanger can play.";
  return "There are no albums to shuffle. Save some albums in Spotify, then refresh your library.";
}

function findList(id) {
  return state.lists?.find((list) => list.id === id) ?? null;
}

function findSpotifyPlaylist(id) {
  return state.spotifyPlaylists?.find((playlist) => playlist.id === id) ?? null;
}

function genreAlbums(genre) {
  const wanted = String(genre).toLowerCase(); // older versions saved genres in lowercase
  const entry = state.genres?.find((item) => item.genre.toLowerCase() === wanted);
  if (!entry) return null;
  const ids = new Set(entry.albumIds);
  return eligibleAlbums((state.library?.albums ?? []).filter((album) => ids.has(album.id)), state.settings);
}

function libraryAlbums() {
  return eligibleAlbums(state.library?.albums ?? [], state.settings);
}

// ---------------------------------------------------------------- leaving an album out

// Takes album `index` out of the shuffle that's playing, and only that: there
// can be all sorts of reasons to skip an album today, so nothing is remembered.
async function excludeAlbum(index) {
  const session = state.session;
  const album = session?.albums[index];
  if (!album) return;
  const removed = await player.removeAlbum(session, index, state.playback?.device?.id ?? state.deviceId);
  if (removed.wasCurrent && index < session.albums.length) expectPlayback({ albumIndex: index, isPlaying: true });
  render();
  const createdAt = session.createdAt;
  showBanner(`Took “${album.name}” out of this shuffle.`, {
    label: "Undo",
    run: () =>
      act(async () => {
        if (state.session?.createdAt === createdAt) await player.restoreAlbum(state.session, removed);
      }),
  });
}

async function albumsForSource(source, onProgress) {
  if (source.type === "genre") {
    const albums = genreAlbums(source.genre);
    if (!albums) throw new Error(`“${source.genre}” isn’t one of your genres right now. Pick another genre.`);
    return albums;
  }
  if (source.type === "spotify") return loadSpotifyAlbums(source.id, { fresh: true });
  if (source.type !== "list") return libraryAlbums();
  if (!state.lists) {
    throw new Error(
      state.listsError?.unavailable ? state.listsError.message : "Your DiscChanger playlists are still loading. Try again in a moment.",
    );
  }
  const list = findList(source.id);
  if (!list) throw new Error("That DiscChanger playlist no longer exists. Pick another under Shuffle from.");
  return albumsWithTracks(list.albums, state.library?.albums ?? [], onProgress);
}

// If the saved choice isn't in its menu (a genre named differently by an older
// version, a playlist that was deleted), switch to what the menu shows, so
// what you see is always what plays.
function reconcileSource() {
  // A kind chosen in the menu but nothing in it yet: take its first item.
  if (state.pickerKind && state.pickerKind !== "library" && currentSource().type !== state.pickerKind) {
    pickFirstItem(state.pickerKind);
  }
  const source = currentSource();
  if (source.type === "library") return;
  const items = pickerItems(source.type);
  if (!items?.length) return; // still loading, or nothing to choose
  const chosen = String(source.id ?? source.genre);
  if (items.some((item) => item.value === chosen)) return;
  const sameName = items.find((item) => item.value.toLowerCase() === chosen.toLowerCase());
  if (sameName) return chooseItem(source.type, sameName.value);
  // A genre may simply not be found yet: only move on once genres have been looked up.
  if (source.type === "genre" && (state.genresLoading || !state.genresChecked)) return;
  chooseItem(source.type, items[0].value);
}

// Last check before shuffling: use exactly what the menu shows.
function syncSourceFromMenu() {
  const kind = $("source-kind").value;
  if (kind === "library") {
    if (currentSource().type !== "library") setSource({ type: "library" });
    return;
  }
  const value = $("source-item").value;
  if (!value) return;
  const source = currentSource();
  if (source.type !== kind || String(source.id ?? source.genre) !== value) chooseItem(kind, value);
}

// The "Shuffle from" menu: first what kind, then which one.
function chooseKind(kind) {
  state.pickerKind = kind;
  if (kind === "library") return setSource({ type: "library" });
  if (kind === "genre") loadGenres(); // quick when everything's been looked up already
  if (kind === "list" && !state.lists) loadAlbumLists();
  if (kind === "spotify" && !state.spotifyPlaylists) loadSpotifyPlaylists();
  pickFirstItem(kind);
  render();
}

// After choosing a kind, start with its first item, so there's always
// something ready to shuffle.
function pickFirstItem(kind) {
  if (state.pickerKind !== kind || currentSource().type === kind) return;
  const first = pickerItems(kind)?.[0];
  if (first) chooseItem(kind, first.value);
}

function chooseItem(kind, value) {
  if (kind === "genre") setSource({ type: "genre", genre: value });
  else if (kind === "list") setSource({ type: "list", id: value });
  else if (kind === "spotify") setSource({ type: "spotify", id: value, name: findSpotifyPlaylist(value)?.name ?? "Spotify playlist" });
}

// [{ value, label }] for the second menu, or null while loading.
function pickerItems(kind) {
  if (kind === "genre") {
    return state.genres?.map(({ genre, albumIds }) => ({ value: genre, label: `${genre} (${albumIds.length})` })) ?? null;
  }
  if (kind === "list") {
    return state.lists?.map((list) => ({ value: list.id, label: `${list.name} (${countText(list.albums.length, "album")})` })) ?? null;
  }
  if (kind === "spotify") return state.spotifyPlaylists?.map((playlist) => ({ value: playlist.id, label: playlist.name })) ?? null;
  return [];
}

// Genres are looked up by your site on Deezer, a dozen albums at a time; the
// menu fills in as they arrive. Albums looked up before are known straight away.
let genreRetryTimer = null;

// `quiet`: started automatically, so don't complain about a local test copy.
async function loadGenres({ quiet = false } = {}) {
  if (state.genresLoading || !state.library) return;
  clearTimeout(genreRetryTimer);
  state.genresLoading = true;
  render();
  try {
    await findGenres(state.library.albums, (known, progress) => {
      state.genreIndex = known;
      state.genreProgress = progress.total ? progress : null;
      if (state.genreGate) renderGenreGate();
      refreshGenreList();
      pickFirstItem("genre");
      render();
    });
  } catch (error) {
    if (error instanceof ListsError && error.unavailable) {
      if (!quiet) {
        showBanner("Genres are looked up by your Netlify site, so they only work at your site’s web address, not on a copy running on this computer.");
      }
      return;
    }
    if (error instanceof GenreLookupError) {
      genreRetryTimer = setTimeout(loadGenres, 3 * 60 * 1000); // quietly try again in a few minutes
    }
    handleError(error, { label: "Try again", run: loadGenres });
  } finally {
    state.genresLoading = false;
    state.genresChecked = true;
    state.genreProgress = null;
    if (state.genreGate) closeGenreGate();
    refreshGenreList();
    pickFirstItem("genre");
    render();
  }
}

// The first-time "Finding genres" screen, reusing the library loading screen.
function openGenreGate() {
  state.genreGate = true;
  stopPolling();
  $("loading-title").textContent = "Finding genres";
  $("loading-skip-line").hidden = false;
  showView("loading");
  renderGenreGate();
}

function renderGenreGate() {
  const progress = state.genreProgress;
  $("loading-text").textContent = progress
    ? `${progress.done} of ${countText(progress.total, "album")}. Genres come from Deezer, and this only happens once.`
    : "Looking up your albums’ genres…";
  $("loading-meter").style.width = progress ? `${Math.round((progress.done / progress.total) * 100)}%` : "0%";
}

function closeGenreGate() {
  state.genreGate = false;
  $("loading-skip-line").hidden = true;
  $("loading-title").textContent = "Reading your library";
  showView("main");
  route();
}

// The small bar on the main page while genres load in the background.
function renderGenreStatus() {
  const progress = state.genreProgress;
  const show = Boolean(state.genresLoading && progress?.total && !state.genreGate);
  $("genre-status").hidden = !show;
  if (!show) return;
  $("genre-status-text").textContent = `Finding genres: ${progress.done} of ${countText(progress.total, "album")}.`;
  $("genre-meter").style.width = `${Math.round((progress.done / progress.total) * 100)}%`;
}

function refreshGenreList() {
  if (!state.library) return;
  const genres = genresInLibrary(state.library.albums, state.genreIndex);
  state.genres = genres.length || !state.genresLoading ? genres : null;
  if (currentSource().type === "genre") reconcileSource();
}

async function loadSpotifyPlaylists() {
  if (state.spotifyPlaylistsLoading) return;
  state.spotifyPlaylistsLoading = true;
  state.spotifyPlaylistsError = null;
  renderListsEverywhere();
  try {
    state.spotifyPlaylists = await fetchMyPlaylists();
  } catch (error) {
    state.spotifyPlaylistsError = error;
    handleError(error, { label: "Try again", run: loadSpotifyPlaylists });
  } finally {
    state.spotifyPlaylistsLoading = false;
    pickFirstItem("spotify");
    reconcileSource();
    renderListsEverywhere();
  }
}

// A Spotify playlist's albums, read fresh at most every few minutes.
async function loadSpotifyAlbums(id, { fresh = false } = {}) {
  const cached = state.spotifyAlbums.get(id);
  if (cached?.albums && !fresh && Date.now() - cached.fetchedAt < 5 * 60_000) return cached.albums;
  if (cached?.loading) return cached.loading;
  const loading = fetchPlaylistAlbums(id)
    .then((albums) => {
      state.spotifyAlbums.set(id, { albums, fetchedAt: Date.now() });
      return albums;
    })
    .catch((error) => {
      state.spotifyAlbums.delete(id);
      if (error instanceof SpotifyError && [403, 404].includes(error.status) && !isNotRegistered(error)) {
        throw new Error("DiscChanger can’t read that Spotify playlist. It may have been deleted, or it may be private to someone else.");
      }
      throw error;
    })
    .finally(() => renderListsEverywhere());
  state.spotifyAlbums.set(id, { ...cached, loading });
  if (!fresh) renderListsEverywhere();
  return loading.catch((error) => {
    if (!fresh) handleError(error);
    throw error;
  });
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
  $("playlist-note").hidden = hasSession; // explained once, before the first shuffle

  if (hasSession) {
    renderNow();
    renderQueue();
  } else {
    renderStart();
    applyTint(null);
  }
  renderSettings();
  renderLibraryLine();
  renderGenreStatus();
  renderDeviceButton();
  renderBusy();
}

function renderStart() {
  const source = currentSource();
  const library = state.library?.albums ?? [];
  const count = library.length;

  let sourceAlbums = library;
  if (source.type === "genre") sourceAlbums = genreAlbums(source.genre) ?? library;
  if (source.type === "list") sourceAlbums = findList(source.id)?.albums ?? library;
  if (source.type === "spotify") sourceAlbums = state.spotifyAlbums.get(source.id)?.albums ?? library;
  const title = source.type === "library" && count === 0 ? "No saved albums yet." : "Listen to albums, like you used to.";
  $("start-title").textContent = title;
  const empty = source.type === "library" && count === 0;
  $("start-lede").hidden = empty;
  $("start-empty").hidden = !empty;

  const crateAlbums = sourceAlbums.length ? sourceAlbums : library;
  const crateKey = `${source.type}:${source.id ?? source.genre ?? ""}:${state.library?.fetchedAt}:${crateAlbums.length}`;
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
  const key = `${session.createdAt}:${current}:${session.albums.map((album) => album.id).join(",")}`;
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
        <button type="button" class="queue-exclude" data-exclude-index="${i}"
          aria-label="Take ${escapeHtml(album.name)} out of this shuffle" title="Take this album out of this shuffle">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6L19 6.4 17.6 5 12 10.6z" /></svg>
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
  renderSourcePicker();
}

function renderSourcePicker() {
  const source = currentSource();
  const kind = state.pickerKind ?? source.type;
  $("source-kind").value = kind;

  const field = $("source-item-field");
  field.hidden = kind === "library";
  $("source-item-label").textContent =
    kind === "genre" ? "Genre" : kind === "list" ? "DiscChanger playlist" : "Spotify playlist";

  const select = $("source-item");
  const items = pickerItems(kind);
  const loading =
    (kind === "genre" && state.genresLoading) ||
    (kind === "list" && state.listsLoading) ||
    (kind === "spotify" && state.spotifyPlaylistsLoading);
  let options;
  if (!items) options = [{ value: "", label: loading ? (kind === "genre" ? "Finding genres…" : "Loading…") : "Couldn’t load these" }];
  else if (items.length === 0) {
    options = [
      {
        value: "",
        label:
          kind === "genre"
            ? loading
              ? "Finding genres…"
              : "No genres found"
            : kind === "list"
              ? "No DiscChanger playlists yet"
              : "No Spotify playlists found",
      },
    ];
  } else options = items;

  const key = JSON.stringify([kind, options]);
  if (select.dataset.key !== key) {
    select.dataset.key = key;
    select.innerHTML = options
      .map((option) => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}</option>`)
      .join("");
  }
  select.disabled = !items?.length;
  const chosen = source.type === kind ? source.id ?? source.genre : null;
  if (chosen && items?.some((item) => item.value === chosen)) select.value = chosen;
}

// How many albums the next shuffle can pick from, or null while unknown.
function shuffleableCount() {
  const source = currentSource();
  if ((state.pickerKind ?? source.type) !== source.type) return 0; // a kind with nothing chosen yet
  if (source.type === "list") return findList(source.id)?.albums.length ?? null;
  if (source.type === "spotify") return state.spotifyAlbums.get(source.id)?.albums?.length ?? null;
  if (source.type === "genre") return genreAlbums(source.genre)?.length ?? null;
  return libraryAlbums().length;
}

function renderLibraryLine() {
  const source = currentSource();
  const kind = state.pickerKind ?? source.type;
  const parts = [];
  let link = null;

  if (kind !== source.type) {
    // A kind was chosen but nothing in it yet; the menu says why.
  } else if (source.type === "genre") {
    const albums = genreAlbums(source.genre);
    if (albums) parts.push(`${countText(albums.length, "album")} in your library are “${source.genre}”.`);
  } else if (source.type === "list") {
    const list = findList(source.id);
    parts.push(list ? `${countText(list.albums.length, "album")} in “${list.name}”.` : "Loading your DiscChanger playlists…");
    link = { href: `#playlist-${encodeURIComponent(source.id)}`, label: "Edit this playlist" };
  } else if (source.type === "spotify") {
    const albums = state.spotifyAlbums.get(source.id)?.albums;
    parts.push(albums ? `${countText(albums.length, "album")} in “${source.name}”.` : "Reading the playlist…");
    link = { href: `#spotify-${encodeURIComponent(source.id)}`, label: "See its albums" };
  } else {
    const albums = state.library?.albums ?? [];
    const eligible = eligibleAlbums(albums, state.settings).length;
    if (state.libraryLoading) {
      parts.push("Updating your library…");
    } else if (state.library) {
      parts.push(
        eligible === albums.length
          ? `${countText(albums.length, "album")} in your library.`
          : `Shuffling from ${eligible} of your ${albums.length} saved albums.`,
      );
      parts.push(`Updated ${timeAgo(state.library.fetchedAt)}.`);
    }
  }

  $("library-text").textContent = parts.join(" ");
  $("refresh-library").hidden = state.libraryLoading || kind === "list" || kind === "spotify";
  $("edit-source").hidden = !link;
  if (link) {
    $("edit-source").href = link.href;
    $("edit-source").textContent = link.label;
  }
  const isPlaylist = kind === "list" || kind === "spotify";
  $("singles-field").hidden = isPlaylist;
  $("count-field").hidden = isPlaylist; // playlists always play all their albums
  $("shuffle-button").disabled = state.busy || !shuffleableCount();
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
  $("detail-shuffle").disabled = busy || !findList(state.detail?.id)?.albums.length;
  $("spotify-shuffle").disabled =
    busy || !state.spotifyAlbums.get(state.spotifyDetail?.id)?.albums?.length || !findSpotifyPlaylist(state.spotifyDetail?.id);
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

async function loadAlbumLists() {
  if (state.listsLoading) return;
  state.listsLoading = true;
  state.listsError = null;
  renderListsEverywhere();
  try {
    const { lists, version, hadExclusions } = await loadLists();
    state.lists = lists;
    state.listsVersion = version;
    if (hadExclusions) listsChanged(); // v3 remembered left-out albums; saving now clears them
  } catch (error) {
    state.listsError = error;
    // On a local test copy there's simply no storage: say so on the page, quietly.
    if (!(error instanceof ListsError && error.unavailable)) {
      handleError(error, { label: "Try again", run: loadAlbumLists });
    }
  } finally {
    state.listsLoading = false;
    reconcileSource();
    renderListsEverywhere();
  }
}

function renderListsEverywhere() {
  if ($("view-main").hidden) return;
  if (state.page === "playlists") renderLists();
  if (state.page === "playlist") renderDetail();
  if (state.page === "spotify") renderSpotifyDetail();
  render(); // the player page's "Shuffle from" menu
}

function renderLists() {
  const lists = state.lists;
  const query = state.listFilter.trim().toLowerCase();
  const shown = (lists ?? []).filter((list) => !query || list.name.toLowerCase().includes(query));

  let status = "";
  if (state.listsError?.unavailable) status = state.listsError.message;
  else if (!lists && state.listsLoading) status = "Loading your DiscChanger playlists…";
  else if (!lists && state.listsError) status = "Your DiscChanger playlists couldn’t be loaded.";
  else if (lists && lists.length === 0) status = "No DiscChanger playlists yet. Name one above to make your first.";
  else if (lists && shown.length === 0) status = "No DiscChanger playlists match that name.";
  $("lists-status").textContent = status;
  $("new-list-form").hidden = !lists;
  $("list-filter-field").hidden = (lists?.length ?? 0) + (state.spotifyPlaylists?.length ?? 0) < 10;

  // Spotify playlists, read-only here
  const spotifyPlaylists = state.spotifyPlaylists;
  const spotifyShown = (spotifyPlaylists ?? []).filter((playlist) => !query || playlist.name.toLowerCase().includes(query));
  let spotifyStatus = "";
  if (!spotifyPlaylists && state.spotifyPlaylistsLoading) spotifyStatus = "Loading your Spotify playlists…";
  else if (!spotifyPlaylists && state.spotifyPlaylistsError) spotifyStatus = "Your Spotify playlists couldn’t be loaded.";
  else if (spotifyPlaylists && spotifyPlaylists.length === 0) spotifyStatus = "No Spotify playlists found.";
  else if (spotifyPlaylists && spotifyShown.length === 0 && query) spotifyStatus = "No Spotify playlists match that name.";
  $("spotify-status").textContent = spotifyStatus;
  $("spotify-rows").innerHTML = spotifyShown
    .map((playlist) => {
      const songs = playlist.songCount == null ? "" : countText(playlist.songCount, "song");
      return `<li>
        <a class="row row-link" href="#spotify-${encodeURIComponent(playlist.id)}">
          ${thumbHtml(playlist.thumb)}
          <span class="row-text">
            <span class="row-title">${escapeHtml(playlist.name)}</span>
            <span class="row-sub">${escapeHtml(songs)}</span>
          </span>
        </a>
      </li>`;
    })
    .join("");

  $("list-rows").innerHTML = shown
    .map(
      (list) => `<li>
        <a class="row row-link" href="#playlist-${encodeURIComponent(list.id)}">
          ${mosaicHtml(list.albums)}
          <span class="row-text">
            <span class="row-title">${escapeHtml(list.name)}</span>
            <span class="row-sub">${countText(list.albums.length, "album")}</span>
          </span>
        </a>
      </li>`,
    )
    .join("");
}

function newList() {
  const input = $("new-list-name");
  const name = input.value.trim();
  if (!name) {
    input.focus();
    return;
  }
  if (!state.lists) return;
  const list = { id: newListId(), name: name.slice(0, 100), createdAt: new Date().toISOString(), albums: [] };
  state.lists = [list, ...state.lists];
  input.value = "";
  listsChanged();
  window.location.hash = `#playlist-${list.id}`;
}

function openList(id) {
  if (state.detail?.id !== id) {
    state.detail = {
      id,
      query: "",
      results: null, // albums from the last Spotify search
      resultsQuery: "",
      searching: false,
      libraryShown: LIBRARY_PAGE,
      renaming: false,
      confirmingDelete: false,
    };
    $("album-search").value = "";
  }
  renderDetail();
}

function renderDetail() {
  const detail = state.detail;
  if (!detail) return;
  const list = findList(detail.id);

  let meta;
  if (state.listsError) meta = state.listsError.unavailable ? state.listsError.message : "Your DiscChanger playlists couldn’t be loaded.";
  else if (!state.lists) meta = "Loading…";
  else if (!list) meta = "This DiscChanger playlist doesn’t exist any more. It may have been deleted on another device.";
  else meta = countText(list.albums.length, "album");

  $("detail-title").textContent = list?.name ?? "DiscChanger playlist";
  $("detail-meta").textContent = meta;
  $("save-status").textContent = list ? saveStatusText() : "";
  $("detail-actions").hidden = !list;
  $("detail-body").hidden = !list;
  if (!list) return;

  $("title-row").hidden = detail.renaming;
  $("rename-form").hidden = !detail.renaming;
  $("delete-confirm").hidden = !detail.confirmingDelete;
  $("delete-name").textContent = list.name;
  $("detail-shuffle").disabled = state.busy || list.albums.length === 0;
  $("detail-empty").hidden = list.albums.length > 0;
  $("detail-albums").innerHTML = list.albums.map((album) => tileHtml(album)).join("");
  renderAddAlbums();
}

function saveStatusText() {
  if (state.listsSaveFailed) return "Not saved yet";
  if (state.listsSaving || state.listsDirty) return "Saving…";
  return "Saved";
}

// The album finder: typing filters your saved albums right away; Search
// Spotify looks up albums you haven't saved.
function renderAddAlbums() {
  const detail = state.detail;
  const list = findList(detail?.id);
  if (!list) return;
  const inList = new Set(list.albums.map((album) => album.id));

  const action = (album, from) =>
    inList.has(album.id)
      ? `<span class="pill pill-done">Added</span>`
      : `<button type="button" class="pill" data-add-album="${escapeHtml(album.id)}" data-from="${from}"
          aria-label="Add ${escapeHtml(album.name)}">Add</button>`;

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
    const results = await searchSpotifyAlbums(query);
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

function addToList(albumId, from) {
  const list = findList(state.detail?.id);
  if (!list || list.albums.some((album) => album.id === albumId)) return;
  const pool = from === "search" ? state.detail.results ?? [] : state.library?.albums ?? [];
  const album = pool.find((item) => item.id === albumId);
  if (!album) return;
  list.albums = [...list.albums, listAlbum(album)];
  listsChanged();
}

function removeFromList(albumId) {
  const list = findList(state.detail?.id);
  if (!list) return;
  list.albums = list.albums.filter((album) => album.id !== albumId);
  listsChanged();
}

function renameList(name) {
  const list = findList(state.detail?.id);
  const trimmed = name.trim().slice(0, 100);
  if (!list || !trimmed) {
    $("rename-input").focus();
    return;
  }
  list.name = trimmed;
  state.detail.renaming = false;
  listsChanged();
}

function deleteList() {
  const id = state.detail?.id;
  if (!id || !state.lists) return;
  state.lists = state.lists.filter((list) => list.id !== id);
  if (state.settings.source?.type === "list" && state.settings.source.id === id) {
    state.settings.source = { type: "library" };
    state.pickerKind = null; // back to your library in the "Shuffle from" menu
    saveSettings();
  }
  state.detail = null;
  listsChanged();
  window.location.hash = "#playlists";
}

// ---------------------------------------------------------------- one Spotify playlist

function openSpotifyPlaylist(id) {
  if (state.spotifyDetail?.id !== id) state.spotifyDetail = { id };
  if (!state.spotifyPlaylists && !state.spotifyPlaylistsLoading) loadSpotifyPlaylists();
  loadSpotifyAlbums(id).catch(() => {}); // errors are shown already
  renderSpotifyDetail();
}

function renderSpotifyDetail() {
  const detail = state.spotifyDetail;
  if (!detail) return;
  const playlist = findSpotifyPlaylist(detail.id);
  const entry = state.spotifyAlbums.get(detail.id);
  const albums = entry?.albums ?? null;

  $("spotify-title").textContent = playlist?.name ?? "Spotify playlist";
  $("spotify-meta").textContent = albums
    ? countText(albums.length, "album")
    : entry?.loading
      ? "Reading the playlist…"
      : "DiscChanger couldn’t read this playlist.";
  $("spotify-open").href = playlist?.url ?? `https://open.spotify.com/playlist/${detail.id}`;
  $("spotify-shuffle").disabled = state.busy || !albums?.length || !playlist;
  $("spotify-copy").disabled = !albums?.length || !state.lists;
  $("spotify-copy").hidden = Boolean(state.listsError);
  $("spotify-albums").innerHTML = (albums ?? []).map((album) => tileHtml(album, { removable: false })).join("");
}

// Makes a DiscChanger playlist with the same albums (each will play whole).
function copySpotifyPlaylist() {
  const id = state.spotifyDetail?.id;
  const albums = state.spotifyAlbums.get(id)?.albums;
  if (!albums?.length || !state.lists) return;
  const name = findSpotifyPlaylist(id)?.name ?? "Spotify playlist";
  const list = { id: newListId(), name: name.slice(0, 100), createdAt: new Date().toISOString(), albums: albums.map(listAlbum) };
  state.lists = [list, ...state.lists];
  listsChanged();
  window.location.hash = `#playlist-${list.id}`;
}

// ---------------------------------------------------------------- saving album playlists

// Edits show up right away; they're saved to your site shortly after, a few
// at a time.
let saveTimer = null;

function listsChanged() {
  state.listsDirty = true;
  state.listsSaveFailed = false;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveAlbumLists, 600);
  renderListsEverywhere();
}

async function saveAlbumLists() {
  clearTimeout(saveTimer);
  if (state.listsSaving || !state.listsDirty || !state.lists) return; // a running save picks up new edits after
  state.listsSaving = true;
  state.listsDirty = false;
  state.listsSaveFailed = false;
  renderListsEverywhere();

  try {
    state.listsVersion = await saveLists(state.lists, state.listsVersion);
  } catch (error) {
    if (error instanceof ListsConflict) {
      state.lists = error.lists;
      state.listsVersion = error.version;
      state.listsDirty = false;
      showBanner(
        "Your DiscChanger playlists were changed on another device, so this page now shows the latest version. Check that your last change is there.",
      );
    } else {
      state.listsDirty = true;
      state.listsSaveFailed = true;
      handleError(error, { label: "Try again", run: saveAlbumLists });
    }
  } finally {
    state.listsSaving = false;
    if (state.listsDirty && !state.listsSaveFailed) saveTimer = setTimeout(saveAlbumLists, 300);
    renderListsEverywhere();
  }
}

function tileHtml(album, { removable = true } = {}) {
  const cover = album.thumb ?? album.image;
  const partial =
    album.totalTracks && album.tracks?.length < album.totalTracks
      ? `<span class="tile-note">${album.tracks.length} of ${album.totalTracks} songs</span>`
      : "";
  const remove = removable
    ? `<button type="button" class="tile-remove" data-remove-album="${escapeHtml(album.id)}"
        aria-label="Remove ${escapeHtml(album.name)}">Remove</button>`
    : "";
  return `<li class="tile">
    ${cover ? `<img class="tile-cover" src="${escapeHtml(cover)}" alt="" width="300" height="300" loading="lazy" />` : `<span class="tile-cover"></span>`}
    <span class="tile-title">${escapeHtml(album.name)}</span>
    <span class="tile-artist">${escapeHtml(album.artists.join(", "))}</span>
    ${partial}${remove}
  </li>`;
}

// Four covers in a square for a playlist, or one cover when there are fewer.
function mosaicHtml(albums) {
  const covers = albums.map((album) => album.thumb ?? album.image).filter(Boolean).slice(0, 4);
  if (covers.length < 4) return thumbHtml(covers[0] ?? null);
  return `<span class="mosaic">${covers
    .map((cover) => `<img src="${escapeHtml(cover)}" alt="" width="24" height="24" loading="lazy" />`)
    .join("")}</span>`;
}

function countText(count, noun) {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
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

// `action` is { label, run } for a button or { label, href } for a link.
function showBanner(message, action) {
  $("banner-text").textContent = message;
  const button = $("banner-action");
  const link = $("banner-link");
  bannerAction = action?.run ?? null;
  button.hidden = !action?.run;
  link.hidden = !action?.href;
  if (action?.run) button.textContent = action.label;
  if (action?.href) {
    link.href = action.href;
    link.textContent = action.label;
  }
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
  if (isNotRegistered(error)) {
    showBanner(
      "Spotify says this account isn’t allowed to use DiscChanger yet. Whoever set up DiscChanger needs to add this account’s Spotify email under User Management in the Spotify Developer Dashboard, spelled exactly as on the Spotify account. Then connect again.",
      { label: "Sign out", run: signOutAndReload },
    );
    return;
  }
  if (error instanceof SpotifyError && error.reason === "QUOTA_EXCEEDED") {
    state.pausedUntil = Date.now() + (error.retryAfter ?? 600) * 1000;
  }
  if (error instanceof player.NoDeviceError) {
    // Opening Spotify wakes it up; coming back here then starts playback.
    state.pendingPlay = Date.now();
    showBanner(error.message, { label: "Open Spotify", href: player.spotifyAppLink(state.session) });
    return;
  }
  showBanner(describeError(error), action);
}

function signOutAndReload() {
  auth.signOut();
  window.location.assign(auth.redirectUri());
}

function describeError(error) {
  if (error instanceof SpotifyError && error.status) {
    if (error.status === 429 && error.reason === "QUOTA_EXCEEDED") {
      return "Spotify has paused requests from DiscChanger for a while. Music already playing in Spotify keeps going. Try the controls again later.";
    }
    if (error.status === 429) return "Spotify is getting too many requests from DiscChanger. Wait a minute, then try again.";
    if (error.status === 403) {
      return `Spotify refused that request. Playback controls need Spotify Premium, and your Spotify account must own DiscChanger’s Spotify app or be added under its User Management. Spotify said: “${error.message}”`;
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
