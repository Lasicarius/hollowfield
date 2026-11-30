import { Badges } from "../../../common/src/definitions/badges";
import { Emotes } from "../../../common/src/definitions/emotes";
import { Guns } from "../../../common/src/definitions/items/guns";
import { Melees } from "../../../common/src/definitions/items/melees";
import { Throwables } from "../../../common/src/definitions/items/throwables";
import { FSWatcher, watch } from "chokidar";
import { readFileSync } from "fs";
import { parse } from "hjson";
import { readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "vite";
import { Brand } from "../../../common/src/brand";

const PLUGIN_NAME = "vite-translations-plugin";

export const REFERENCE_LANGUAGE = "en";
export const LANGUAGES_DIRECTORY = "src/translations/";

const files = readdirSync(LANGUAGES_DIRECTORY).filter(file => file.endsWith(".hjson")).sort();

const virtualModuleIds = [
    "virtual:translations-manifest",
    ...files.map(f => `virtual:translations-${f.slice(0, -".hjson".length)}`)
];

const resolveId = (id: string): string | undefined => virtualModuleIds.includes(id) ? id : undefined;

const load = (id: string): string | undefined => translationsCache.get(id);

const translationsCache = new Map<string, string>();

const METADATA_KEYS = ["name", "flag", "mandatory", "no_space", "no_resize", "percentage", "html_lang"];

const regions = ["region_1v1", "region_ea1v1", "region_test"];

const keyFilter = (key: string): boolean => (
    !METADATA_KEYS.includes(key)
    && !Guns.hasString(key)
    && !Melees.hasString(key)
    && !Throwables.hasString(key)
    && !Emotes.hasString(key)
    && !Badges.hasString(key)
    && !regions.includes(key)
);

function calculateValidRatio(keys: string[], validKeys: readonly string[]): number {
    return keys.filter(key => validKeys.includes(key)).length / validKeys.length;
}

/*
 * Branding of translation strings.
 *
 * The language files come from upstream and name it about a hundred times. Rather
 * than editing every file (and conflicting with every upstream merge), each value is
 * rewritten here as the files are loaded:
 *
 * 1. Keys in DROPPED_KEYS (upstream-only features: featured creators, partners, the
 *    QQ toggle) are removed from every language.
 * 2. Keys in OVERRIDDEN_KEYS carried upstream URLs or contacts. Their English text is
 *    replaced with a neutral one and the other languages drop the key, so the client
 *    falls back to that English text.
 * 3. Every remaining mention of the upstream name becomes Brand.name.
 * 4. A value that still mentions upstream, its domain or any URL fails the build, so
 *    a string added by an upstream merge cannot reach the client unnoticed.
 */
const DROPPED_KEYS = ["featured_youtubr", "featured_streamr", "partners", "msg_contact", "settings_hide_qq"];

const OVERRIDDEN_KEYS: Readonly<Record<string, string>> = {
    msg_punishment_vpn_reason: "VPNs and proxies are not allowed on this server. Please disable your VPN or proxy to play.",
    report_instructions: "<p>Player reports are not available on this server yet.</p>"
};

const upstreamName = Brand.upstream.name;
const UPSTREAM_NAME_PATTERN = new RegExp(`${upstreamName}(?:\\.io)?`, "gi");
const FORBIDDEN_PATTERN = new RegExp(`${upstreamName}|surviv|hasanger|https?://|www\\.|ko-?fi|discord`, "i");

function brandTranslations(language: string, content: Record<string, string>): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(content)) {
        if (DROPPED_KEYS.includes(key)) continue;

        let text = value;
        if (key in OVERRIDDEN_KEYS) {
            if (language !== REFERENCE_LANGUAGE) continue;
            text = OVERRIDDEN_KEYS[key];
        }

        if (typeof text === "string" && !METADATA_KEYS.includes(key)) {
            text = text.replace(UPSTREAM_NAME_PATTERN, Brand.name);
            if (FORBIDDEN_PATTERN.test(text)) {
                throw new Error(`[${PLUGIN_NAME}] ${language}.hjson, key "${key}" still points at upstream or a URL: ${text}. Add it to DROPPED_KEYS or OVERRIDDEN_KEYS.`);
            }
        }
        result[key] = text;
    }
    return result;
}

export interface TranslationManifest {
    readonly name: string
    readonly flag: string
    readonly percentage: string
    /** Loading the language is required on client */
    readonly mandatory?: boolean
    readonly no_resize?: boolean
    readonly no_space?: boolean
    readonly html_lang?: string
}
export type TranslationsManifest = Record<string, TranslationManifest>;

export async function buildTranslations(): Promise<void> {
    const start = performance.now();

    const manifest: TranslationsManifest = {};

    let reportBuffer = `# Translation File Reports

This file is a report of all errors and missing keys in the translation files of this game.

`;

    const ValidKeys: readonly string[] = Object.keys(brandTranslations(REFERENCE_LANGUAGE, parse(readFileSync(`${LANGUAGES_DIRECTORY + REFERENCE_LANGUAGE}.hjson`, "utf8")) as Record<string, string>))
        .filter(keyFilter);

    for (const filename of files) {
        const language = filename.slice(0, -".hjson".length);
        const content = brandTranslations(language, parse(await readFile(LANGUAGES_DIRECTORY + filename, "utf8")) as Record<string, string>);

        manifest[language] = {
            name: content.name,
            flag: content.flag,
            mandatory: Boolean(content.mandatory),
            no_resize: Boolean(content.no_resize),
            no_space: Boolean(content.no_space),
            percentage: content.percentage ?? `${Math.round(100 * calculateValidRatio(Object.keys(content), ValidKeys))}%`
        };

        translationsCache.set(`virtual:translations-${language}`, `export const translations=${JSON.stringify(content)}`);

        const keys = Object.keys(content).filter(keyFilter);

        let languageReportBuffer = `## ${content.flag} ${content.name} (${Math.round(100 * calculateValidRatio(keys, ValidKeys))}% Complete) - ${filename}\n\n`;

        // Find invalid keys
        const invalidKeys = keys.filter(k => !ValidKeys.includes(k)).map(key => `- Key \`${key}\` is not a valid key`).join("\n");
        if (invalidKeys.length > 0) {
            languageReportBuffer += `### Invalid Keys\n\n${invalidKeys}\n\n`;
        } else {
            languageReportBuffer += "### (No Invalid Keys)\n\n";
        }

        // Find undefined keys
        const undefinedKeys = ValidKeys.filter(k => !keys.includes(k)).map(key => `- Key \`${key}\` is not defined`).join("\n");
        if (undefinedKeys.length > 0) {
            languageReportBuffer += `### Undefined Keys\n\n${undefinedKeys}\n\n`;
        } else {
            languageReportBuffer += "### (No Undefined Keys)\n\n";
        }

        reportBuffer += languageReportBuffer;
    }

    const cases = files.map(f => {
        const lang = f.slice(0, -".hjson".length);
        return `case "${lang}":return (await import("virtual:translations-${lang}")).translations;`;
    }).join("");
    translationsCache.set("virtual:translations-manifest", `export const manifest=${JSON.stringify(manifest)};export const importTranslation=async t=>{switch(t){${cases}}}`);

    await writeFile("../TRANSLATIONS_REPORT.md", reportBuffer);
    await buildTypings(ValidKeys);

    console.log(`Built translations for ${files.length} languages in ${Math.round(performance.now() - start)} ms`);
}

export async function buildTypings(keys: readonly string[]): Promise<void> {
    let buffer = "// WARN: THIS FILE IS AUTOGENERATED. DO NOT EDIT!\n";
    buffer += "export type TranslationKeys=";
    buffer += [
        ...keys,
        ...Guns.definitions.map(({ idString }) => idString),
        ...Melees.definitions.map(({ idString }) => idString),
        ...Throwables.definitions.map(({ idString }) => idString)
    ].sort().map(key => `"${key}"`).join("\n|");
    buffer += ";";

    await writeFile("src/scripts/utils/translations/typings.ts", buffer);
}

export function translations(): Plugin[] {
    let watcher: FSWatcher;
    let buildTimeout: NodeJS.Timeout | undefined;

    return [
        {
            name: `${PLUGIN_NAME}:build`,
            apply: "build",
            async buildStart() {
                await buildTranslations();
            },
            resolveId,
            load
        },
        {
            name: `${PLUGIN_NAME}:serve`,
            apply: "serve",
            async configureServer(server) {
                await buildTranslations();

                watcher = watch("src/translations").on("change", (filename: string): void => {
                    clearTimeout(buildTimeout);

                    buildTimeout = setTimeout(() => {
                        void buildTranslations().then(() => {
                            const id = filename.slice(filename.lastIndexOf(path.sep) + 1, -".hjson".length);
                            const module = server.moduleGraph.getModuleById(`virtual:translations-${id}`);
                            if (module !== undefined) void server.reloadModule(module);
                            const module2 = server.moduleGraph.getModuleById("virtual:translations-manifest");
                            if (module2 !== undefined) void server.reloadModule(module2);
                        });
                    }, 500);
                });
            },
            closeBundle: async() => {
                await watcher.close();
            },
            resolveId,
            load
        }
    ];
}
