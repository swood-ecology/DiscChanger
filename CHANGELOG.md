# Changelog

## v3.1 (December 21, 2026)

- **× only affects the shuffle that's playing.** Skipping an album can be about the moment rather than the genre, so DiscChanger no longer remembers left-out albums for genres, your library or Spotify playlists, and no longer removes them from DiscChanger playlists. Undo still works. The "left out" count and Manage are gone, and anything v3 remembered is cleared.

## v3 (December 21, 2026)

- **Leave albums out.** Each album in the Album order list has a × button. It takes the album out of the current shuffle (skipping to the next album if it's the one playing) and remembers it: left out of that genre, of your library shuffles or of that Spotify playlist from now on, or taken out of a DiscChanger playlist. Undo is offered each time, and Manage lists what's left out so you can put albums back. Saved on your site, so it applies on every device.
- **Fixed: "None of your saved albums are “jazz” any more."** Genres saved by the MusicBrainz versions were lowercase; they now match Deezer's ("Jazz"). And whenever the "Shuffle from" menu shows something different from what was saved, DiscChanger now goes with what the menu shows.

## v2.8 (December 21, 2026)

- **Genres load about twice as fast or more.** Your site now looks up several albums on Deezer at once (still under Deezer's limit of about 10 requests a second) instead of waiting for each answer before asking the next, and handles 20 albums per request instead of 6. A 300-album library takes about a minute.

## v2.7 (December 21, 2026)

- **Genres load up front, with a progress bar.** The first time you open DiscChanger, a "Finding genres" screen follows "Reading your library" and shows how far along it is, so the genre menu is ready when you get to it. You can skip it and start listening; genres keep loading in the background.
- After the first time, newly saved albums are looked up when the app opens, with a small progress bar under "Shuffle from".

## v2.6 (December 21, 2026)

- **Genres now come from Deezer.** MusicBrainz was slow (one request a second), often too busy to answer, and missing many albums. Deezer's public catalog matches albums exactly by barcode, allows about ten requests a second, and gives each album broad genres like Pop, Rock, Jazz or Soul & Funk. Your library is covered in about two minutes.
- Your DiscChanger site asks Deezer (Deezer doesn't let web pages ask it directly) and saves the results under your Spotify account, so other devices get them straight away.
- Albums with Christmas or holiday in the title also count as "Christmas", since Deezer has no Christmas section.
- What the MusicBrainz versions saved in your browser is cleared.

## v2.4 (December 21, 2026)

- **Genres from artists and albums.** Each album now gets its artist's genres plus its own genres from MusicBrainz, so far more albums have a genre and album-specific ones like "christmas music" still work.
- **Broad genres.** Styles also count toward their main genre: "indie rock" and "art rock" are in Rock, "synth-pop" is in Pop.
- **Faster first look-up.** Artists are looked up first, so most albums have genres within a few minutes, and most look-ups now take one request instead of two or three.
- Genres are looked up again from scratch once, because they're now stored differently.

## v2.3 (December 21, 2026)

- **Patient with a busy MusicBrainz.** MusicBrainz often turns requests away when it's overloaded, which a web page can see as a failed connection. DiscChanger now waits a little longer each time and keeps trying, shows "MusicBrainz is busy, so DiscChanger is waiting" instead of an error, and if it stays busy for minutes, pauses and carries on by itself later. Genres found so far are always kept.

## v2.2 (December 21, 2026)

- New opening line on the start and sign-in screens: "Listen to albums, like you used to." The explanation of the "DiscChanger now playing" playlist moved to small print by the Shuffle button, shown until your first shuffle.

## v2.1 (December 21, 2026)

- **Genres now come from MusicBrainz.** Spotify no longer shares genres with apps like DiscChanger, so v2's genre option found none. DiscChanger now finds each album on MusicBrainz (by title and artist, or barcode) and uses that album's genres, or its artist's when the album has none.
- The look-up runs once per album at one request per second, fills the genre menu in as it goes, and is saved on your site so your other devices don't repeat it.
- The footer credits MusicBrainz.

## v2 (December 21, 2026)

Covers the roadmap's v1 (album playlists) and v2 (genres).

- **Renamed to DiscChanger.** The Spotify playlist it plays from is now "DiscChanger now playing"; the old "Album Shuffle" playlist is reused and renamed.
- **DiscChanger playlists.** Make named lists of albums on the new Playlists page: add albums from your saved albums or a Spotify search, remove them, rename or delete a list. Saved by the site (a Netlify Function with Netlify Blobs) under each person's Spotify account, so they're on every device.
- **Spotify playlists.** Shuffle any playlist you made or follow, album by album, or save its albums as a DiscChanger playlist.
- **Genres.** Shuffle just one genre of your library. Genres come from the albums' artists.
- **Waking Spotify.** When Spotify is asleep on your phone (common in the car), DiscChanger shows an Open Spotify link and starts playing when you come back.
- **Clearer sign-up error.** Someone who isn't on the app's User Management list is told exactly that, with a Sign out button.
- Messages stay on screen while you scroll.
- The website moved into a `public/` folder; the project now has a `package.json` and the function in `netlify/functions/`.

## v0.1 (December 21, 2026)

- Added previous song and next song buttons next to the album buttons. Skipping past an album's last song starts the next album, and "previous song" restarts the current song if it has been playing for a few seconds, like in the Spotify app.
- Added the version number to the page footer, so you can tell which version is live.
- Added `netlify.toml` so Netlify publishes the files as they are when the project is linked to GitHub.

## v0 (December 20, 2026)

- First version: connect Spotify, shuffle the albums saved in your library, and play each one start to finish.
- Album order list, previous and next album, device picker, and album-tinted page.
