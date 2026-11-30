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
     * POSITIONING_LINE, not filled in yet: one sentence that says what the game is
     * and who it is for. Used as the description of every page and of the share
     * preview (`og:description`, `twitter:description`), and in the "about"
     * paragraph of the credits page. While empty, those use `description` above.
     * Do not invent one.
     */
    positioningLine: "",

    /**
     * DOMAIN, not filled in yet: the public host name of the released game, for
     * example "play.example.com", without "https://" and without a path. Used for
     * the canonical link of every page, and to tell the released site from a test
     * deployment: every page is built asking search engines not to index it, and
     * the deployment removes that request only when its public address is on
     * this host. While empty, no deployment can be indexed.
     */
    domain: "",

    /**
     * CONTACT, not filled in yet: how players reach whoever runs the game, as an
     * e-mail address or an https:// address. Shown on the privacy and terms pages.
     * While empty, those pages say that a contact address will be published
     * before the public launch.
     */
    contact: "",

    /**
     * Public source of this fork. GPL-3.0 requires the
     * source to stay reachable, and the in-game credits link here.
     */
    repoUrl: "https://github.com/Lasicarius/hollowfield",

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
        /**
         * DISCORD_URL, not filled in yet: the invite link of the game's Discord
         * server. Used for the Discord button on the main menu, which is hidden
         * while this is empty. A deployment can also set it without a rebuild,
         * as `discordUrl` in the client's `config.js`; that value wins.
         */
        discord: "",
        telegram: "",
        youtube: "",
        wiki: "",
        donate: ""
    }
} as const;

export type BrandLinkName = keyof typeof Brand.links;

/** The settings above that are still empty, by the names they are known by. */
export function unfilledBrandSettings(): string[] {
    const settings: ReadonlyArray<readonly [string, string]> = [
        ["POSITIONING_LINE", Brand.positioningLine],
        ["DOMAIN", Brand.domain],
        ["DISCORD_URL", Brand.links.discord],
        ["CONTACT", Brand.contact]
    ];
    return settings.filter(([, value]) => value.trim() === "").map(([name]) => name);
}

/**
 * `domain` as a bare host name in lower case: no scheme, user, port, path,
 * query or trailing dot, so "HTTPS://Play.Example.com.:443/" becomes
 * "play.example.com". An empty string while `domain` is empty.
 *
 * Every build writes this to `release-host.txt` at the root of the client, and
 * the deployment compares it with the host of its public address to decide
 * whether its pages may be indexed.
 */
export function releaseHost(domain: string = Brand.domain): string {
    return domain
        .trim()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
        .replace(/[/?#].*$/s, "")
        .replace(/^.*@/, "")
        .replace(/:\d*$/, "")
        .replace(/\.+$/, "")
        .toLowerCase();
}

/** The description of the pages and the share preview: the positioning line, else `description`. */
export function pageDescription(): string {
    return Brand.positioningLine.trim() || Brand.description;
}
