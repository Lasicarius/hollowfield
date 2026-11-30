import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Plugin } from "vite";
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
 * - Loads `config.js` before the game on every page. That file is where a
 *   deployment sets the API address without rebuilding (see docs/DEPLOY.md).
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

export function buildInfo(): Plugin {
    let buildId = "dev";

    return {
        name: "build-info",

        config(_config, { command }) {
            if (command === "build") buildId = resolveBuildId();
            return { define: { BUILD_ID: JSON.stringify(buildId) } };
        },

        transformIndexHtml() {
            return [{
                tag: "script",
                attrs: { src: "./config.js" },
                injectTo: "head-prepend"
            }];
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
