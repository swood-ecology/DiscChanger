# Changelog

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
