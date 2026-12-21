// Turns Spotify's album and playlist data into the album objects the shuffle
// uses. Pure functions only: no network, no DOM.
//
// An album here looks like:
//   { id, uri, name, artists: ["…"], type, year, image, thumb, url,
//     tracks: ["spotify:track:…", …] }
// `tracks` are the songs to play, in the album's own order.

// Album details without the track list.
export function describeAlbum(album) {
  const images = [...(album.images ?? [])].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const thumb = [...images].reverse().find((image) => (image.width ?? 0) >= 160) ?? images[images.length - 1];
  return {
    id: album.id,
    uri: album.uri ?? `spotify:album:${album.id}`,
    name: album.name || "Untitled album",
    artists: (album.artists ?? []).map((artist) => artist.name).filter(Boolean),
    type: album.album_type, // "album", "single" or "compilation"
    year: (album.release_date ?? "").slice(0, 4),
    image: images[0]?.url ?? null,
    thumb: thumb?.url ?? null,
    url: album.external_urls?.spotify ?? null,
    upc: album.external_ids?.upc ?? null, // barcode, for matching the album on Deezer (genres)
  };
}

// The part of an album saved in an album playlist (no songs: those are
// looked up when you shuffle).
export function listAlbum(album) {
  return {
    id: album.id,
    name: album.name,
    artists: album.artists ?? [],
    year: album.year ?? "",
    image: album.image ?? null,
    thumb: album.thumb ?? null,
    url: album.url ?? null,
  };
}

// Groups a Spotify playlist's songs by album. Each album keeps only the songs
// that are in the playlist, put back in the album's own order (disc, then
// track number), so an album added whole plays whole and a song you left out
// stays out. Albums are listed in the order they first appear.
export function albumsFromPlaylistItems(entries) {
  const groups = new Map();

  entries.forEach((entry, index) => {
    const track = entry?.item ?? entry?.track; // `track` is the older name
    if (!track || track.type !== "track" || entry.is_local || track.is_local) return;
    if (!track.uri || !track.album?.id) return;

    let group = groups.get(track.album.id);
    if (!group) {
      group = { album: describeAlbum(track.album), total: track.album.total_tracks ?? null, songs: [], seen: new Set() };
      groups.set(track.album.id, group);
    }
    if (group.seen.has(track.uri)) return; // the same song added twice
    group.seen.add(track.uri);
    group.songs.push({ uri: track.uri, disc: track.disc_number ?? 1, number: track.track_number ?? 0, index });
  });

  return [...groups.values()].map(({ album, total, songs }) => ({
    ...album,
    totalTracks: total,
    tracks: songs
      .sort((a, b) => a.disc - b.disc || a.number - b.number || a.index - b.index)
      .map((song) => song.uri),
  }));
}

// Case- and accent-insensitive text matching for the album finder.
export function matchesQuery(album, query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = fold(`${album.name} ${album.artists.join(" ")} ${album.year ?? ""}`);
  return words.every((word) => text.includes(word));
}

function fold(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}
