import { FSWatcher, watch } from "chokidar";
import { readFileSync } from "fs";
import { type SpritesheetData } from "pixi.js";
import spritesheetc, { type BuilderOptions } from "spritesheetc";
import { type Plugin } from "vite";
import { Modes, type SpritesheetNames } from "../../../common/src/definitions/modes";
import { type ResolvedArt, resolveArt, resolveOverlayDir, selectedSheets } from "./art-overlay";

const PLUGIN_NAME = "vite-spritesheet-plugin";

export interface ImageSpritesheetImporter {
    readonly importSpritesheet: (name: string) => Promise<{ readonly spritesheets: SpritesheetData[] }>
}

const spritesheetNames = Object.keys(Modes) as SpritesheetNames[];

const spritesheetVirtualModuleIds = spritesheetNames.flatMap(dir => [
    `virtual:image-spritesheets-low-res-${dir}`,
    `virtual:image-spritesheets-high-res-${dir}`
]);

const virtualModuleIds = [
    "virtual:image-spritesheets-importer-low-res",
    "virtual:image-spritesheets-importer-high-res",
    ...spritesheetVirtualModuleIds
];

const files = new Map<string, Buffer>();
const modules = new Map<string, string>();

/**
 * Builds the importer modules. Sheets not in `packed` throw when imported instead of resolving
 * to nothing, so a build made with `SPRITESHEET_MODES` fails loudly on a mode it left out.
 */
const makeImporters = (packed: readonly SpritesheetNames[] = spritesheetNames): void => {
    for (const res of ["low", "high"]) {
        const cases = spritesheetNames.map(dir =>
            packed.includes(dir)
                ? `case "${dir}":return await import("virtual:image-spritesheets-${res}-res-${dir}");`
                : `case "${dir}":throw new Error(${JSON.stringify(`Spritesheet "${dir}" was not packed in this build (SPRITESHEET_MODES=${packed.join(",")})`)});`
        ).join("");
        const importer = `export const importSpritesheet=async t=>{switch(t){${cases}default:throw new Error("Unknown spritesheet: "+t)}}`;
        modules.set(`virtual:image-spritesheets-importer-${res}-res`, importer);
    }
};
makeImporters();

/** Resolved sprite lists, cached until the art changes (dev) or for the whole build. */
let resolvedArt: ResolvedArt | undefined;
const getResolvedArt = (sheets: readonly SpritesheetNames[] = spritesheetNames): ResolvedArt => {
    if (resolvedArt === undefined) {
        resolvedArt = resolveArt({ sheets });
        for (const warning of resolvedArt.warnings) console.warn(warning);
        console.log(resolvedArt.summary);
    }
    return resolvedArt;
};

const resolveId = (id: string): string | undefined => virtualModuleIds.includes(id) ? id : undefined;

const load = (id: string): string | undefined => {
    if (!virtualModuleIds.includes(id)) return;
    let data = modules.get(id);
    if (!data) {
        try {
            const spritesheetName = id.slice(id.lastIndexOf("-") + 1) as SpritesheetNames;
            buildSpritesheets(spritesheetName, ".spritesheet-cache", "fast");
        } catch (e) {
            console.error(e);
            return;
        }
        data = modules.get(id);
    }
    return data;
};

function buildSpritesheets(spritesheetName: SpritesheetNames, outputDir: string, speed: BuilderOptions["speed"]): void {
    const inputs = getResolvedArt().sheets.get(spritesheetName);
    if (inputs === undefined) throw new Error(`Spritesheet "${spritesheetName}" was not resolved`);
    if (inputs.length === 0) {
        // Empty manifest (spritesheetc rejects an empty input list)
        modules.set(`virtual:image-spritesheets-low-res-${spritesheetName}`, "export const spritesheets=[]");
        modules.set(`virtual:image-spritesheets-high-res-${spritesheetName}`, "export const spritesheets=[]");
        return;
    }
    const filenames = spritesheetc.buildSpritesheets({
        inputs: [...inputs],
        outputDir,
        atlasName: spritesheetName,
        resolutions: [0.5, 1],
        speed
    });
    const lowSheets: string[] = [];
    const highSheets: string[] = [];
    for (const file of filenames) {
        const sheets = file.includes("@0.5x") ? lowSheets : highSheets;
        let json = readFileSync(`${file}.json`, "utf8");
        if (outputDir === "client/dist/img/atlases") { // please fix me i am awful
            json = json.replace("client/dist/", "");
        }
        let alteredFile = file;
        if (file.startsWith("client/dist/img/atlases/")) { // please fix me i am awful
            alteredFile = file.replace("client/dist/img/atlases/", "");
        }
        sheets.push(json);
        files.set(`img/atlases/${alteredFile}`, readFileSync(file));
    }
    modules.set(`virtual:image-spritesheets-low-res-${spritesheetName}`, `export const spritesheets=[${lowSheets.join()}]`);
    modules.set(`virtual:image-spritesheets-high-res-${spritesheetName}`, `export const spritesheets=[${highSheets.join()}]`);
}

export function imageSpritesheet(): Plugin[] {
    let watcher: FSWatcher;

    return [
        {
            name: `${PLUGIN_NAME}:build`,
            apply: "build",
            buildStart() {
                const sheets = selectedSheets(spritesheetNames) as SpritesheetNames[];
                if (sheets.length !== spritesheetNames.length) {
                    console.log(`SPRITESHEET_MODES: packing only ${sheets.join(", ")}`);
                }
                makeImporters(sheets);
                resolvedArt = undefined;
                getResolvedArt(sheets);
                for (const sheet of sheets) {
                    buildSpritesheets(sheet, "client/dist/img/atlases", "slow");
                }
            },
            generateBundle() {
                for (const [fileName, source] of files) {
                    this.emitFile({ type: "asset", fileName, source });
                }
            },
            resolveId,
            load
        },
        {
            name: `${PLUGIN_NAME}:serve`,
            apply: "serve",
            configureServer(server) {
                const onChange = (): void => {
                    resolvedArt = undefined;
                    // Invalidate all spritesheet modules
                    // TODO Invalidate only modules affected by the detected changes
                    for (const moduleId of spritesheetVirtualModuleIds) {
                        modules.delete(moduleId);
                        const module = server.moduleGraph.getModuleById(moduleId);
                        if (module !== undefined) void server.reloadModule(module);
                    }
                };
                const overlayDir = resolveOverlayDir();
                watcher = watch(overlayDir === undefined ? ["public/img/game"] : ["public/img/game", overlayDir], { ignoreInitial: true })
                    .on("add", onChange)
                    .on("change", onChange)
                    .on("unlink", onChange);

                return () => {
                    server.middlewares.use((req, res, next) => {
                        if (req.originalUrl === undefined) return next();

                        const file = files.get(req.originalUrl.slice(1));
                        if (file === undefined) return next();

                        res.writeHead(200, { "Content-Type": "image/webp" });
                        res.end(file);
                    });
                };
            },
            closeBundle: async() => {
                await watcher.close();
            },
            resolveId,
            load
        }
    ];
}
