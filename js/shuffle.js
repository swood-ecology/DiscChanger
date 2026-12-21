// The album-shuffle engine. Pure functions only: no network, no DOM.
//
// v0 feeds it every album in your library. v1 (album playlists) and v2
// (genres) only need to change which albums go in: the shuffling stays here.

// Spotify playlists hold at most 10,000 items.
export const PLAYLIST_TRACK_LIMIT = 10_000;

// Fisher–Yates shuffle. Returns a new array.
export function shuffled(items, random = Math.random) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function eligibleAlbums(albums, { includeSingles = true } = {}) {
  return albums.filter((album) => album.tracks.length > 0 && (includeSingles || album.type !== "single"));
}

// Picks `albumCount` albums in random order (0 means all of them) and lays
// their tracks end to end, each album in its own track order.
export function buildShuffle(albums, { albumCount = 25, random = Math.random, trackLimit = PLAYLIST_TRACK_LIMIT } = {}) {
  const picked = [];
  const uris = [];

  for (const album of shuffled(albums, random)) {
    if (albumCount > 0 && picked.length >= albumCount) break;
    if (uris.length + album.tracks.length > trackLimit) continue;
    picked.push({
      id: album.id,
      name: album.name,
      artists: album.artists,
      year: album.year,
      image: album.image,
      thumb: album.thumb,
      url: album.url,
      start: uris.length, // position of the album's first track in the playlist
      length: album.tracks.length,
    });
    uris.push(...album.tracks);
  }

  return { albums: picked, uris };
}

// Which album in the shuffle is Spotify playing? Matches on the track first,
// then the album ID, then the album name and artist (Spotify sometimes swaps
// in an equivalent track from another release of the same album).
export function locateAlbum(session, item) {
  if (!session || !item) return -1;

  const position = session.uris?.indexOf(item.uri) ?? -1;
  if (position !== -1) {
    const index = session.albums.findIndex((album) => position >= album.start && position < album.start + album.length);
    if (index !== -1) return index;
  }

  const byId = session.albums.findIndex((album) => album.id === item.album?.id);
  if (byId !== -1) return byId;

  const name = item.album?.name?.toLowerCase();
  const artist = (item.album?.artists?.[0]?.name ?? item.artists?.[0]?.name)?.toLowerCase();
  return session.albums.findIndex(
    (album) => album.name.toLowerCase() === name && album.artists[0]?.toLowerCase() === artist,
  );
}

// 1-based track number within the current album, or null if unknown.
export function trackNumberInAlbum(session, albumIndex, item) {
  const album = session?.albums?.[albumIndex];
  if (!album || !item) return null;
  const albumUris = session.uris?.slice(album.start, album.start + album.length) ?? [];
  const index = albumUris.indexOf(item.uri);
  return index === -1 ? null : index + 1;
}
