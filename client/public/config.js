// Runtime configuration, loaded before the game on every page.
//
// Replace or edit this file at deploy time to point an already built client at
// your servers; no rebuild is needed. It must be served without caching.
// A native app shell can instead define window.__GAME_CONFIG__ before the page
// loads; values set that way win over the ones here.
//
// Keys (all optional):
//   apiUrl     Base URL of the API, e.g. "https://play.example.com". If absent,
//              the address compiled in with VITE_API_URL is used.
//   webUrl     Public web address of the game, used in team invite links.
//   platform   "ios" or "android", set by native shells only.
//   updateUrl  Store page to open when a native shell has to be updated.
window.__GAME_CONFIG__ = Object.assign({}, window.__GAME_CONFIG__);
