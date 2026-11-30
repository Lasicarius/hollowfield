/**
 * The game's public identity. This is the only place it is defined.
 *
 * Page titles, meta tags, the web manifest, loading and splash text, the credits
 * entry, server log lines and storage keys all read from here. To rename the game,
 * change this file and nothing else.
 *
 * Pure data with no imports, so the client, the server and the Vite config can all
 * load it.
 */
export const Brand = {
    /** The game's title. */
    name: "Hollowfield",

    /** Used where space is tight: home-screen icon label, browser tab on mobile. */
    shortName: "Hollowfield",

    /** Lowercase ASCII identifier for storage keys, container names and file names. */
    slug: "hollowfield",

    tagline: "Post-apocalyptic 2D battle royale",

    description: "Scavenge an abandoned village, outlast the infected and every other survivor. A free 2D battle royale that runs in your browser.",

    /**
     * Public source of this fork. GPL-3.0 requires the
     * source to stay reachable, and the in-game credits link here.
     */
    repoUrl: "https://github.com/Lasicarius/hollowfield",

    /** Canonical site URL for meta tags. Empty until a production domain exists. */
    siteUrl: "",

    /** Browser chrome and splash background on mobile. */
    themeColor: "#2b2a22",
    backgroundColor: "#4d4a33",

    /** The project this game is a fork of. Shown in the credits entry; do not remove. */
    upstream: {
        name: "Suroi",
        repoUrl: "https://github.com/HasangerGames/suroi",
        license: "GPL-3.0",
        licenseUrl: "https://www.gnu.org/licenses/gpl-3.0.html"
    },

    /**
     * Our own community and support links. A link left empty is not rendered,
     * so nothing here can point at upstream by accident.
     */
    links: {
        discord: "",
        telegram: "",
        youtube: "",
        wiki: "",
        donate: ""
    }
} as const;

export type BrandLinkName = keyof typeof Brand.links;
