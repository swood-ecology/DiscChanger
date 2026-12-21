# DiscChanger (v2.4)

Plays albums in random order, each one from first track to last. Shuffle the albums saved in your Spotify library, just one genre of them, a DiscChanger playlist (a list of albums you make in the app), or one of your Spotify playlists.

You sign in with Spotify, press **Shuffle albums**, and music starts on whichever device has Spotify open (your phone, computer, a speaker, the car).

## How it works

### Playing

Spotify's API can't queue a whole album, and anything you add to the queue jumps ahead of the rest of the current album. So DiscChanger:

1. Puts the albums in random order, keeping each album's tracks in their real order.
2. Writes that sequence into one private Spotify playlist called **DiscChanger now playing** (rewritten every time you shuffle, so don't add songs to it). If you used an earlier version, its "Album Shuffle" playlist is reused and renamed.
3. Plays that playlist with Spotify's own shuffle turned off.

Because Spotify itself is playing a normal playlist, music keeps going after you close the page or lock your phone. The page shows the current album and the album order. You can skip to the previous or next song or album, or jump to any album in the list.

### What to shuffle

Under **Shuffle from** on the main page:

- **Your library:** the albums saved in Your Library → Albums. "Albums per shuffle" picks how many.
- **A genre in your library:** genres come from [MusicBrainz](https://musicbrainz.org), the free, open music encyclopedia, because Spotify no longer shares genres with apps like DiscChanger. See "Genres" below.
- **A DiscChanger playlist:** a list of albums you make on the **Playlists** page (see below). All its albums play.
- **A Spotify playlist:** any playlist you made or follow. DiscChanger groups its songs by album and plays the albums in random order, each in its own track order. Songs that aren't in the playlist are skipped, so a playlist of whole albums plays them whole.

### Genres

Genres come from [MusicBrainz](https://musicbrainz.org). An album's genres are:

- **its artist's top genres** (most artists on MusicBrainz have some),
- **plus the album's own genres** where MusicBrainz has them, such as "christmas music" on a holiday album,
- **plus the broad genre of each style**, so "indie rock" and "art rock" also count as Rock, and "synth-pop" as Pop.

The first time you choose **A genre in your library**, DiscChanger looks things up in two passes: first each artist, which gives nearly every album a genre within a few minutes, then each album's own genres. The menu fills in as it goes and you can shuffle at any point. MusicBrainz asks every app to make at most one request per second, so the whole thing takes roughly 10 to 20 minutes for 300 albums, longer when MusicBrainz is busy. Keep the page open and on screen until it's done; browsers slow down pages in background tabs.

Results are saved in your browser and on your DiscChanger site under your Spotify account, so your other devices get them without looking anything up, and later only new artists and albums need a look-up. Anything with no genre is tried again after two months.

Genre names are MusicBrainz's, such as "christmas music" or "indie rock".

### DiscChanger playlists

A DiscChanger playlist is a list of albums, not songs. On the **Playlists** page you can make one, give it a name, and add albums by searching your saved albums or all of Spotify. You can also open any of your Spotify playlists there and select **Save as a DiscChanger playlist** to start from its albums.

Spotify has no such thing as a playlist of albums, so your DiscChanger site stores them itself: a small server function (`netlify/functions/lists.mjs`) saves them in Netlify Blobs, Netlify's built-in storage. The function checks your Spotify sign-in and files your lists under your Spotify account, so they're on every device you sign in on, and everyone you've added to the app sees only their own.

## What you need

- **Spotify Premium.** Spotify only lets apps control playback for Premium accounts, and apps on its free Personal tier only work while the app's owner has Premium.
- The Spotify app open on some device when you press play.
- A Netlify site deployed from GitHub (see below). DiscChanger playlists need the server function, which deploys along with the site from GitHub; dragging the `public` folder onto Netlify wouldn't include it.

## Project layout

| Path | What it is |
| --- | --- |
| `public/` | The website: everything that runs in your browser |
| `public/index.html` | The page and all its screens |
| `public/styles.css` | The look, in light and dark mode |
| `public/config.js` | Your Spotify Client ID and the name of the playing playlist |
| `public/js/auth.js` | Spotify sign-in (Authorization Code with PKCE) and token refresh |
| `public/js/api.js` | Spotify Web API calls, with retry on rate limits |
| `public/js/library.js` | Reads and caches your saved albums; looks up the songs of other albums; Spotify album search |
| `public/js/genres.js` | Finds album genres on MusicBrainz, one request per second, and remembers them |
| `public/js/lists.js` | Loads and saves your DiscChanger playlists through your site |
| `public/js/spotifyPlaylists.js` | Lists your Spotify playlists and reads one as a set of albums |
| `public/js/albums.js` | Small helpers for album data and searching |
| `public/js/shuffle.js` | The album-shuffle logic (no network, easy to test and reuse) |
| `public/js/player.js` | Writes the playing playlist and controls playback |
| `public/js/tint.js` | Picks a color from the album cover for the page tint |
| `public/js/app.js` | Connects the screens to everything above |
| `netlify/functions/lists.mjs` | The server function that stores DiscChanger playlists and found genres |
| `netlify.toml` | Tells Netlify to publish `public/` and where the function is |
| `package.json` | Lists `@netlify/blobs`, which Netlify installs when it builds |
| `CHANGELOG.md` | What changed in each version |

## 1. Create your Spotify app

1. Go to <https://developer.spotify.com/dashboard> and log in with your Spotify account.
2. Select **Create app**. Fill in a name and description, add the redirect URI `http://127.0.0.1:8000/` (for testing on your computer), and tick **Web API**. Save.
3. In the app's **Settings**, copy the **Client ID** into `public/config.js`.

The Client ID isn't a secret: this app signs in with Spotify's PKCE flow, which never uses the Client Secret. Never put the Client Secret in this project.

## 2. Try it on your computer

```bash
cd public
python3 -m http.server 8000 --bind 127.0.0.1
```

Then open **http://127.0.0.1:8000/** (use `127.0.0.1`, not `localhost`: Spotify no longer accepts `localhost` in redirect URIs).

Everything works this way except DiscChanger playlists, which need the server function. The Playlists page says so. To test those, use your live site, or run the site with the Netlify CLI (`npm install -g netlify-cli`, then `netlify dev` in the project folder), which runs the function too.

## 3. Put it online with Netlify and GitHub

1. Put this folder in a GitHub repository.
2. In Netlify, link your project to that repository (**Project configuration → Build & deploy → Continuous deployment → Link repository**). Leave the build command empty; `netlify.toml` sets the rest.
3. In the Spotify dashboard, add your site's address as a redirect URI, with the trailing slash, for example `https://discchanger.netlify.app/`. The sign-in screen shows the exact address the app sends.

After that, every `git push` updates the site. Nothing needs setting up in Netlify for DiscChanger playlists: storage is created the first time someone saves a list.

**Netlify's free plan has a monthly credit limit, and each production deploy uses some of it.** Group changes into fewer pushes rather than pushing every small edit.

## Sharing it with family

Apps on Spotify's Personal tier can be used by the app owner plus up to five other people. Nobody is added automatically, and Spotify lets anyone go through the sign-in screen, so someone who isn't added can connect but then gets an error.

1. In the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard), open your app and its **User Management** tab.
2. Enter the person's name and the email address of **their Spotify account**, exactly as it is in their Spotify account settings (if they sign in to Spotify with Apple, Google or Facebook, check which email Spotify has).
3. Select **Add user**, then send them your site's address.

Each person needs Spotify Premium to control playback.

## Good to know

- **Your library means saved albums.** Songs you liked one by one aren't included when you shuffle your library. In Spotify, save an album with the **+** button on its page, or add it to a DiscChanger playlist.
- **Playlists play all their albums** in random order. The "Albums per shuffle" setting only applies to your library and genres.
- **Edits are saved automatically** a moment after you make them; the playlist page shows "Saving…" and then "Saved". If you edit the same lists on two devices at once, the second device is told and shows the latest version.
- **Spotify has to be awake.** Spotify only lets apps play on a phone or computer whose Spotify app is in use, and a phone's Spotify app goes to sleep soon after it stops playing (in the car with CarPlay too). When that happens DiscChanger says so and shows an **Open Spotify** link: tap it, then come back to DiscChanger and it starts playing. In Spotify you'll also see the "DiscChanger now playing" playlist; pressing play there works as well.
- **Spotify's own shuffle must stay off.** DiscChanger turns it off when it starts playing and shows a warning with a fix if it gets turned back on.
- **The page checks what's playing** about every 15 seconds while the player is on screen. Spotify limits how many requests Personal-tier apps can make. If you see a message that Spotify has paused requests, music keeps playing and the controls come back later.

## Troubleshooting

- **“INVALID_CLIENT: Invalid redirect URI”**: the address in your browser doesn't exactly match a redirect URI in your Spotify app's settings. Check `http` vs `https`, the trailing slash, and `127.0.0.1` vs `localhost`.
- **“Spotify says this account isn’t allowed to use DiscChanger yet”**: the person isn't on your app's User Management list, or the email there doesn't exactly match their Spotify account's email. Add or fix it, then they sign out of DiscChanger and connect again.
- **“Spotify refused that request” / 403**: playback controls need Spotify Premium.
- **“Spotify is asleep on your devices”**: tap **Open Spotify**, then come back to DiscChanger. Or pick a speaker with the device button at the top.
- **DiscChanger playlists say they only work at your site's address**: you're on a local copy (see step 2), or the site was published by dragging a folder instead of from GitHub.
- **DiscChanger playlists won't load on the live site**: in Netlify, open your project's **Logs → Functions → lists** to see what went wrong.
- **A genre seems to be missing albums**: genres come from MusicBrainz, where some albums and artists (and many "Various Artists" compilations) have none, or are filed under a related genre.
- **“MusicBrainz is busy, so DiscChanger is waiting”**: MusicBrainz is often overloaded and turns requests away for a while. DiscChanger waits a little longer each time and tries again, as MusicBrainz asks. If it stays busy for several minutes, DiscChanger pauses, keeps the genres found so far, and carries on by itself a few minutes later (or when you choose the genre option again).
- **Genres never get going on one network but work on another**: some work and school networks block MusicBrainz. Let it run once from home or on your phone's mobile data; after that the genres are saved on your site and every device has them.

## Next versions

The shuffle logic in `public/js/shuffle.js` takes any list of albums, so new ways of choosing albums plug into it:

- **v1, album playlists:** done.
- **v2, genres:** done.
- **v3, your own files:** Spotify can't play files from your phone or iCloud, so the app would have to play those itself (realistically a native iPhone app) and hand off between Spotify and local playback at album boundaries.
- **v4, more services:** each service has its own sign-in and player (Apple Music has MusicKit JS for the web, for example). Letting the general public use a Spotify-connected app needs Spotify's Business tier, which requires a registered, verified business.
