# Album Shuffle (v1)

Plays albums in random order, each one from first track to last: either the albums saved in your Spotify library, or the albums in one of your playlists.

It's a static web page: plain HTML, CSS and JavaScript with no build step and no server. You sign in with Spotify, press **Shuffle albums**, and music starts on whichever device has Spotify open (your phone, computer, a speaker, the car).

## How it works

Spotify's API can't queue a whole album, and anything you add to the queue jumps ahead of the rest of the current album. So Album Shuffle does this instead:

1. Reads the albums in Your Library → Albums (and caches them in your browser).
2. Puts the albums in random order, keeping each album's tracks in their real order.
3. Writes that sequence into one private playlist in your account called **Album Shuffle** (it is rewritten every time you shuffle, so don't add songs to it).
4. Plays that playlist with Spotify's own shuffle turned off.

Because Spotify itself is playing a normal playlist, music keeps going after you close the page or lock your phone. ### Album playlists

The **Album playlists** page lists your own Spotify playlists. Open one to see the albums in it, add albums from your library or from a Spotify search, or remove albums. Adding an album adds all its songs. You can also make a new album playlist there.

To play one, choose it under **Shuffle from** (or select **Shuffle this playlist** on its page). Album Shuffle groups the playlist's songs by album, puts each album back in its own track order, and shuffles the albums. If you've taken a song out of an album, it stays out.

Album playlists are ordinary Spotify playlists, so they're on all your devices, anyone you've added to the app sees their own, and you can also edit them in the Spotify app. A playlist you already have of whole albums (say, Christmas albums) works as it is.

### The player

The page shows the current album and the album order. You can skip to the previous or next song or album, or jump to any album in the list. See `CHANGELOG.md` for what changed in each version.

## What you need

- **Spotify Premium.** Spotify only lets apps control playback for Premium accounts, and apps on its free Personal tier only work while the app's owner has Premium.
- The Spotify app open on some device when you press play.
- About 15 minutes for the first setup.

## 1. Create your Spotify app

1. Go to <https://developer.spotify.com/dashboard> and log in with your Spotify account.
2. Select **Create app** and fill in:
   - **App name:** Album Shuffle (anything works)
   - **App description:** Shuffles my albums
   - **Redirect URI:** `http://127.0.0.1:8000/` — for testing on your computer. You'll add the live address in step 3.
   - **Which API/SDKs are you planning to use?** tick **Web API**
3. Accept the terms and save.
4. In the app's **Settings**, copy the **Client ID**.
5. Open `config.js` in this folder and paste it in place of `PASTE_YOUR_CLIENT_ID_HERE`.

The Client ID isn't a secret. This app signs in with Spotify's PKCE flow, which never uses the Client Secret, so it's fine for the Client ID to sit in a public web page.

## 2. Try it on your computer

You need Python 3 (already on macOS; on Windows, install it from python.org).

```bash
cd album-shuffle
python3 -m http.server 8000 --bind 127.0.0.1
```

Then open **http://127.0.0.1:8000/** in your browser. Use `127.0.0.1`, not `localhost`: Spotify no longer accepts `localhost` in redirect URIs, and the address in the browser has to match the redirect URI exactly.

Open Spotify on your phone or computer, select **Connect Spotify**, approve, then **Shuffle albums**.

## 3. Put it online (free, with Netlify Drop)

1. Make a free account at <https://app.netlify.com> (without one, a dropped site expires).
2. Go to <https://app.netlify.com/drop> and drag the whole `album-shuffle` folder onto the page.
3. Netlify gives you an address like `https://jolly-otter-12ab34.netlify.app`. To pick a nicer one, open the project's settings and change the project name (for example `album-shuffle-yourname`).
4. Back in the Spotify dashboard, open your app's **Settings → Edit**, add your live address as a second redirect URI, **including the trailing slash**, for example `https://album-shuffle-yourname.netlify.app/`, and save. (If you're not sure what to enter, open the live site before signing in: the sign-in screen shows the exact address.)
5. Open the address on your phone and select **Connect Spotify**.

To update the site later, drag the folder onto the drop area on the project's **Deploys** page, or link the project to GitHub (next section) so it updates itself.

**Other hosts work too.** Anything that serves static files over HTTPS will do, for example GitHub Pages, Cloudflare Pages or Vercel. On GitHub Pages the redirect URI includes the repository name, like `https://yourname.github.io/album-shuffle/`.

## Keeping the code on GitHub

GitHub keeps every version of your code, and once Netlify is linked to it, every change you save on GitHub goes live by itself: no more dragging folders.

1. On <https://github.com>, select **New repository**. Name it (for example `discchanger`), choose Public or Private, and leave "Add a README" unticked, because this folder already has one. Select **Create repository**.
2. On the empty repository's page, select **uploading an existing file**. Open the `album-shuffle` folder and drag everything inside it (the files and the `js` folder, not the outer folder itself) onto the page, then select **Commit changes**.
3. In Netlify, open your project's configuration, find **Continuous deployment**, and select **Link repository**. Choose GitHub, allow Netlify access to the repository, and pick it. Leave the build command empty; `netlify.toml` tells Netlify there's nothing to build.

Your address and Spotify redirect URI stay the same. From then on, to publish a change, upload the changed files to GitHub (**Add file → Upload files**, then **Commit changes**) and Netlify updates the site within a minute.

Public or private repository both work. Nothing in the code is secret: the Client ID in `config.js` is meant to be visible, and the app never uses a Client Secret. Don't ever commit your Client Secret to GitHub.

## 4. On your phone

In Safari, open your site, tap **Share → Add to Home Screen**. If signing in from the home-screen icon ever gets stuck, open the site in Safari, sign in there, and keep it as a bookmark instead.

## Sharing it with family

Apps on Spotify's Personal tier can be used by the app owner plus up to five other people. Add each person's Spotify email in your app's **User Management** page in the dashboard. Each of them needs Premium to control playback.

## Files

| File | What it does |
| --- | --- |
| `index.html` | The page and all its screens |
| `styles.css` | The look, in light and dark mode |
| `config.js` | Your Client ID and the playlist name |
| `js/auth.js` | Spotify sign-in (Authorization Code with PKCE) and token refresh |
| `js/api.js` | Spotify Web API calls, with retry on rate limits |
| `js/library.js` | Reads and caches your saved albums |
| `js/playlists.js` | Lists, reads and edits album playlists, and searches Spotify for albums |
| `js/albums.js` | Turns Spotify data into albums, and groups a playlist's songs by album |
| `js/shuffle.js` | The album-shuffle logic (no network, easy to test and reuse) |
| `js/player.js` | Writes the playlist and controls playback |
| `js/tint.js` | Picks a color from the album cover for the page tint |
| `js/app.js` | Connects the screens to everything above |
| `netlify.toml` | Tells Netlify there's no build step |
| `CHANGELOG.md` | What changed in each version |

## Good to know

- **Your library means saved albums.** Songs you liked one by one aren't included when you shuffle your library. In Spotify, save an album with the **+** button on its page, or put it in an album playlist.
- **Spotify's own shuffle must stay off.** Album Shuffle turns it off when it starts playing and shows a warning with a fix if it gets turned back on.
- **The page checks what's playing** about every 15 seconds while it's open and in front, and not at all when it's hidden. Spotify limits how many requests Personal-tier apps can make. If you see a message that Spotify has paused requests, music keeps playing and the controls come back later.
- **Unavailable tracks** (greyed out in Spotify) are skipped by Spotify as usual.
- **Your library is cached** in the browser and re-read every 12 hours, or when you select **Refresh library**.

## Troubleshooting

- **“INVALID_CLIENT: Invalid redirect URI”** — The address in your browser doesn't exactly match a redirect URI in your app's settings. Check `http` vs `https`, the trailing slash, and `127.0.0.1` vs `localhost`.
- **“Spotify refused that request” / 403** — Your account needs Premium, and if you aren't the app's owner, the owner has to add your Spotify email under **User Management**.
- **“Spotify isn't open on any of your devices”** — Open the Spotify app somewhere and play anything for a second, then try again, or pick a device with the device button at the top.
- **Albums play out of order** — Spotify's shuffle got turned on. Use **Turn it off** on the page, or turn off shuffle in the Spotify app.

## Next versions

The shuffle logic in `js/shuffle.js` takes any list of albums, so the next versions mostly change which albums go in:

- **v1, album playlists:** done. Album playlists are stored as Spotify playlists.
- **v2, genres:** Spotify's album objects don't carry useful genres, but artists do. Look up each album's artists with Get Several Artists (available again for Personal-tier apps since December 2026), cache their genres, and filter albums by them.
- **v3, your own files:** Spotify can't play files from your phone or iCloud, so the app would have to play those itself (an HTML audio player for files you pick, or more realistically a native iPhone app) and hand off between Spotify and local playback at album boundaries.
- **v4, more services:** each service has its own sign-in and player (Apple Music has MusicKit JS for the web, for example). Note that letting the general public use a Spotify-connected app needs Spotify's Business tier, which requires a registered, verified business.
