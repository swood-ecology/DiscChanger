// DiscChanger settings.
//
// 1. Create an app at https://developer.spotify.com/dashboard (choose "Web API").
// 2. Paste its Client ID below. The Client ID isn't a secret: this app uses
//    Spotify's PKCE sign-in, which never needs the Client Secret.
export const CONFIG = {
  clientId: "3cf0f92f0392498fb03ca2654ce43f27",

  // DiscChanger writes each shuffle into one private Spotify playlist with this
  // name and plays it, so playback keeps going after you close the page.
  // The playlist is overwritten every time you shuffle.
  playlistName: "DiscChanger now playing",
};
