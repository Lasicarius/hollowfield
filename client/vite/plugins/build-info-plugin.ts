import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Plugin } from "vite";
import { Brand } from "../../../common/src/brand";
import { GameConstants } from "../../../common/src/constants";

/**
 * Gives every client build an identity and makes the client configurable
 * after it has been built.
 *
 * - Defines `BUILD_ID`. In development it is "dev". In a production build it
 *   is the `BUILD_ID` environment variable if set, otherwise the short git
 *   commit plus a timestamp, so two builds never share an id.
 * - Writes `build.json` into the build output. The server reads this file to
 *   learn which client build is current, and refuses older ones with an
 *   "update required" answer (see `clientBuild` in the server config).
 * - Loads `config.js` before the game on every page, by a path relative to the
 *   page, so a page in a folder (`/privacy/`) loads the one file at the root.
 *   That file is where a deployment sets the API address without rebuilding
 *   (see docs/DEPLOY.md).
 * - Replaces `%BUILD_SOURCE_SENTENCE%` in the pages with a sentence that links
 *   the source code at the commit this build was made from. When the commit is
 *   not known (a build outside a git checkout, with no `BUILD_ID` that starts
 *   with one), the sentence says so and links the repository instead.
 * - Ships the licence text with the client as `LICENSE.txt`, so every copy
 *   of the game that is served carries its GPL-3.0 terms.
 */
function resolveBuildId(): string {
    const fromEnv = process.env.BUILD_ID?.trim();
    if (fromEnv) {
        if (!/^[A-Za-z0-9._-]{1,32}$/.test(fromEnv)) {
            throw new Error(`BUILD_ID must be 1-32 characters from A-Z a-z 0-9 . _ - (got "${fromEnv}")`);
        }
        return fromEnv;
    }

    const stamp = Math.floor(Date.now() / 1000).toString(36);
    try {
        const commit = execFileSync("git", ["rev-parse", "--short=8", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] })
            .toString()
            .trim();
        if (/^[0-9a-f]{8}$/.test(commit)) return `${commit}-${stamp}`;
    } catch { /* not a git checkout, for example inside a container build */ }
    return `b-${stamp}`;
}

/**
 * The commit this build was made from: the checkout's HEAD, else the commit at
 * the start of a `BUILD_ID` such as "1a2b3c4d-<time>" (how deployments name builds).
 */
function resolveCommit(buildId: string): string | undefined {
    try {
        const commit = execFileSync("git", ["rev-parse", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] })
            .toString()
            .trim();
        if (/^[0-9a-f]{40}$/.test(commit)) return commit;
    } catch { /* not a git checkout */ }
    return /^([0-9a-f]{7,40})-/.exec(buildId)?.[1];
}

const escapeHtml = (text: string): string => text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

export function buildInfo(): Plugin {
    let buildId = "dev";
    let commit: string | undefined;

    return {
        name: "build-info",

        config(_config, { command }) {
            if (command === "build") buildId = resolveBuildId();
            commit = resolveCommit(buildId);
            return { define: { BUILD_ID: JSON.stringify(buildId) } };
        },

        transformIndexHtml: {
            order: "pre",
            handler(html, ctx) {
                // "/privacy/index.html" is one folder down from the root
                const depth = ctx.path.replace(/^\/+/, "").split("/").length - 1;
                const configPath = depth === 0 ? "./config.js" : `${"../".repeat(depth)}config.js`;

                const repo = Brand.repoUrl.replace(/\/+$/, "");
                const link = (href: string, text: string): string =>
                    `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
                const sentence = commit === undefined
                    ? `The commit this copy was built from was not recorded; the source is in ${link(repo, "the repository")}.`
                    : `This copy of the game was built from commit ${link(`${repo}/tree/${commit}`, commit.slice(0, 12))}.`;
                const page = html.replace(/%BUILD_SOURCE_SENTENCE%/g, sentence);
                return {
                    html: page,
                    tags: [{
                        tag: "script",
                        attrs: { src: configPath },
                        injectTo: "head-prepend"
                    }]
                };
            }
        },

        generateBundle() {
            this.emitFile({
                type: "asset",
                fileName: "LICENSE.txt",
                source: readFileSync(resolve(__dirname, "../../../LICENSE"), "utf8")
            });
            this.emitFile({
                type: "asset",
                fileName: "build.json",
                source: `${JSON.stringify({
                    buildId,
                    protocolVersion: GameConstants.protocolVersion,
                    builtAt: new Date().toISOString()
                }, null, 2)}\n`
            });
        },

        closeBundle() {
            if (buildId !== "dev") console.log(`Client build id: ${buildId} (protocol ${GameConstants.protocolVersion})`);
        }
    };
}
