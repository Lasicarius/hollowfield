# Art

How sprites get from SVG files into the game, how to swap in private art, and how to find out what a sprite is for. Read "Sprites" in `docs/ARCHITECTURE.md` first.

## The art overlay

Purchased or private art never enters the public repository. It lives in an overlay directory whose SVG files replace same-named sprites before the spritesheets are packed. Without an overlay, the repository art is used and everything still builds and runs.

**Where the overlay is**

1. `ART_OVERLAY_DIR`, if set. Absolute, or relative to the repository root. If it is set but is not a directory, the build fails.
2. Otherwise `<repo root>/art-overlay/` if it exists. The folder is git-ignored.
3. Otherwise there is no overlay.

**Matching rule.** Files are matched by frame name only: the file name without `.svg`. The folders inside the overlay do not matter, but mirroring `img/game/...` keeps it readable (`art-overlay/img/game/obstacles/barrel.svg`).

- A file whose name matches a repository sprite replaces it in every sheet that contains that sprite.
- A file with a new name is added to every mode sheet as a new frame. Reference it from a definition or client code by that name.
- Two overlay files with the same frame name is a build error.

**Brand files.** A top-level `brand/` folder in the overlay holds files the page itself uses, not sprites: the packer skips it (`NON_SPRITE_DIRS` in `art-overlay.ts`). Today that is `brand/studio-mark.svg`, the studio mark on the loading screen: white paths with the ids `ab-a`, `ab-round` and `ab-b` (the two letters and the round between them, animated apart on a first visit). It is inlined into the main page, `index.html`, both by the build and by the development server (`client/vite/plugins/boot-html.ts`, see "Start-up" in `docs/ARCHITECTURE.md`); it never becomes a file of the build or of the repository. Without it the loading screen has no mark.

**Size rule.** A replacement must have the same `width` and `height` as the sprite it replaces (the packer sizes frames from them, and hitboxes are drawn to match). A mismatch prints a warning naming both sizes. With `ART_OVERLAY_STRICT=1` it fails the build; use that for release builds.

**Summary line.** Every build prints one line:

```
art overlay: none, using repository art
art overlay: /path/to/overlay (12 replaced, 3 new, 0 size mismatches)
```

**Dev server.** `bun dev:client` watches the overlay directory as well as `client/public/img/game` and repacks when either changes.

**Packing fewer modes.** `SPRITESHEET_MODES=normal` (comma-separated mode names) makes a production build pack only those modes. A build made that way throws `Spritesheet "fall" was not packed in this build` if the client asks for another mode. Unknown mode names fail the build. Leave it unset for real builds.

```sh
ART_OVERLAY_DIR=/path/to/private/overlay ART_OVERLAY_STRICT=1 bun build:client
SPRITESHEET_MODES=normal bun build:client   # quicker check build
```

**How it works.** `client/vite/plugins/art-overlay.ts` expands each mode manifest (`client/public/img/game/manifests/<mode>.txt`) into an explicit file list, keeps the first file for each frame name (the packer would otherwise pack every duplicate and keep one frame entry), applies the overlay, and hands the list to `spritesheetc`.

## The asset map

`docs/ASSET_MAP.csv` has one row per sprite frame. Regenerate it after adding, renaming or restyling sprites, and commit it:

```sh
bun assetMap                                   # repository art only
ART_OVERLAY_DIR=... bun assetMap               # also fills replacement_file and overlay-only rows; the committed file is generated this way
```

| Column | Meaning |
| --- | --- |
| `sprite_id` | Frame name |
| `file` | The SVG the packer uses (empty for overlay-only frames) |
| `category` | First folder under `img/game/` |
| `sheets` | `shared` (in every mode) or the modes whose manifest adds it; `none` = not packed at all |
| `width_px`, `height_px` | Root `width`/`height` of the SVG (falls back to `viewBox`) |
| `anchor` | Where the sprite is anchored; default `(0.5, 0.5)` |
| `placement` | Position, scale or angle a definition gives the image (building floors and ceilings, held weapons and fists, helmets, door hinges) |
| `used_by` | `kind:idString:role` for every definition that uses the frame, joined by `\|`. `hud:<file>:literal` = named directly in client code |
| `source` | `upstream` (byte-identical to `upstream/master`), `restyled` (changed), `new` (not upstream), `overlay` (overlay-only) |
| `replacement_file` | The overlay file that replaces it, relative to the overlay directory |
| `notes` | Duplicate files, `unreferenced or referenced by a pattern not modelled`, and hand notes from `docs/asset-notes.csv` (`sprite_id,note`, optional) |

An empty `used_by` does not prove a sprite is unused: it may be named by a pattern the generator does not model. Search the code before deleting one.

## Previewing sprites as PNG

The packer can write PNG atlases. From `client/`:

```ts
// preview.ts, run with: bun preview.ts
import spritesheetc from "spritesheetc";
const files = spritesheetc.buildSpritesheets({
    inputs: ["public/img/game/skins/survivor_base.svg", "public/img/game/skins/survivor_fist.svg"],
    outputDir: "../.scratch/preview",
    atlasName: "preview",
    formats: ["png"],
    resolutions: [1],
    speed: "fast",
    allowTrimming: false,
    allowRotation: false,
    cache: false
});
console.log(files); // open the PNG; frame rectangles are in <file>.json
```

`inputs` also takes folders and manifests. Keep previews in `.scratch/` (git-ignored).

## Frame-naming rules

The client looks sprites up by frame name, built from definitions like this (from `client/src/scripts/objects/*.ts` and `managers/*.ts`). `_<n>` means variation frames `_1`, `_2`, ...

| Kind | Frames |
| --- | --- |
| Obstacle | `frames.base ?? idString` (+ `_<n>` per variation), `frames.residue ?? <id>_residue`, `frames.particle ?? <id>_particle` (+ `_<n>`), `frames.leaves_<n>`, `frames.opened` / `activated` / `powered`, `emitParticle`, `gunMount.weapon` |
| Building | `floorImages[].key`, `ceilingImages[].key` and other image lists (`key`, `residue`), `<id>_residue`, plus any frame named in the definition |
| Gun | `<id>` (loot), `<id>_world` (held), `<id>_empty_world` when `image.unloadedWorldImage`, `loot_background_gun_<ammoType>` |
| Melee | `<id>` (loot and held), `<id>_world` when `image.separateWorldImage`, `<id>_used`, `loot_background_melee` |
| Throwable | `<id>`, `animation.liveImage` / `activatedImage` / `pinImage` / `leverImage` / `cook.cookingImage`, each also with `_halloween` |
| Skin | `baseImage ?? <id>_base`, `fistImage ?? <id>_fist` (tinted by `baseTint` / `fistTint`) |
| Armour | `<id>` (loot); helmet `<id>_world`; vest `worldImage ?? vest_world` (tinted by `color`) |
| Backpack | `<id>`, `<id>_world` |
| Ammo, scope, perk, healing | `<id>`; healing particles `health_particle` / `adrenaline_particle` / `<id>_particle` (special) |
| Emote, map ping, map indicator | `<id>` |
| Badge | `getBadgeIdString(id)` (`bdg_` prefix dropped when an emote of that name exists) |
| Decal | `image ?? idString` |
| Synced particle | `frame` + `_<variant>` |
| Bullet | `tracer.image ?? base_trail` |
| Explosion | `_glow_` plus frames named in the definition |
| Particles | a `TintedParticles` name (`common/src/definitions/obstacles.ts`) draws its `base` frame, tinted |

**Anchors.** `SuroiSprite` anchors at `(0.5, 0.5)` (`utils/pixi.ts`, constructor). Exceptions: swivel doors `(0, 0.5)` with the image placed at `hingeOffset` (`objects/obstacle.ts`); bullet tracers `(1, 0.5)`, or `(0.5, 0.5)` when the tracer spins (`objects/bullet.ts`); projectiles use `image.anchor` from the throwable definition (`objects/projectile.ts`); `muzzle_flash` `(0, 0.5)` (`objects/player.ts`). Held weapons keep the centre anchor but get `image.position`, `image.angle` and `image.pivot` from the definition (`player.ts updateWeapon`).

## Style guide

The game keeps the look of classic .io shooters: flat vector shapes, solid fills, thick dark outlines. No gradients, no textures, no pixel art, no shading tricks. Every object must be recognisable at every zoom level, and what the player sees must match what they collide with. Upstream's sprites are already drawn this way, so the look is kept and restyled, not replaced.

**How the restyle is made**

1. `tests/src/restylePalette.ts` (run `cd tests && bun src/restylePalette.ts`) reads every sprite as it is in `upstream/master`, moves its colours into the muted autumn palette, and writes it to the working tree. It never changes geometry, `width`, `height` or `viewBox`, so hitboxes line up exactly as upstream's do. Because the input is always upstream's file, running it twice gives the same result, and it can be re-run after merging new upstream art.
2. Sprites that were then detailed by hand are listed in `tests/src/restyleHandEdited.txt`; the script skips them. Add a file to that list when you hand-edit it.
3. Terrain is not sprites: ground, water, beach, trail and gas colours are `Modes.normal.colors` in `common/src/definitions/modes.ts`.
4. The interface colours are `client/src/scss/palette.scss`.

These files derive from upstream's art, so they are GPL-3.0 and live in this repository.

**Palette**

| Use | Colour |
| --- | --- |
| Outlines (ink) | `#1c1a17`, secondary `#2e2a24` |
| Rust, dark rust, brick | `#a5512b`, `#7a3a1f`, `#8a4b3a` |
| Ochre, straw, bone | `#c08a2e`, `#b9a05c`, `#d8cfb8` |
| Wood, light wood, dark wood | `#6f5536`, `#8c6c44`, `#4a3823` |
| Moss, dry olive, dead grass | `#5f6b3a`, `#6b6a3f`, `#7a7446` |
| Steel, light steel, concrete, asphalt | `#5b6166`, `#8a9093`, `#7d7a70`, `#3f3e3a` |
| Murky water, dried blood | `#3f6672`, `#6e1f1a` |

Colour that carries gameplay meaning is only muted slightly and never shifted in hue: ammo types, loot rarity, the flint crate and the explosive barrel stay distinguishable from each other.

Trees keep an identity so a forest is not one colour: oak rust-orange, birch pale straw with its light trunk, big oak deep red-brown, evergreens dark muted green, bushes olive and ochre.

**Rules for hand detail**

- Bold shapes only. A detail must still read when the sprite is 40 pixels wide. About six new shapes on a small sprite, more on a roof. No stroke thinner than half the sprite's own outline.
- Vocabulary: boards nailed across windows and doors, missing shingles showing dark gaps, a patch of mismatched boards or sheet metal, moss creeping in from an edge, rust blobs and short drips, cracks as dark polylines, a broken or leaning plank, a dent, a stain, a faded hazard label, two or three dead leaves.
- Never draw outside the sprite's original silhouette, never change the root `width`, `height` or `viewBox`, and never make a solid obstacle look passable: a broken fence still spans its full length.
- Keep related frames consistent: variations, `_residue` (the destroyed remains), particles.

**Purchased art**

Purchased packs are reference only. They are shaded and textured, so nothing from them is used as it is, and nothing from them enters this repository. An object that upstream lacks is redrawn by hand as a flat SVG in the style above (6 to 15 shapes, ink outline, palette colours, sized against `pickup_truck.svg`) and saved in the private overlay. A definition that uses such a sprite also gets a plain placeholder of the same frame name and the same `width` and `height` in this repository, so the public build runs without the overlay and the overlay's file replaces the placeholder by frame name (see "The art overlay"). The five wrecked vehicles of the village map work this way (next section).

## Sprites added for the village

The `village` map (`server/src/data/villageMap.ts`) uses upstream buildings and props that the `normal` sheet did not pack before, and a few new frames. `client/public/img/game/manifests/normal.txt` now also lists the following (the village's buildings and obstacles under two comments of their own):

- Buildings: the `barn`, `carport` and `village_church` folders, `medical_camp/medical_camp_office_floor.svg` and `medical_camp/medical_camp_office_ceiling.svg`, and the whole `hay_shed` and `hay_shed_fall` folders (only `hay_shed_ceiling_2.svg` was listed before).
- Decals: `vaccine_syringe_residue.svg`.
- Obstacles: the `barn_door`, `gun_mount_dual_rsh12`, `hay_bale`, `large_medical_bed`, `pickup_truck`, `small_medical_bed`, `toolbox` and five `wreck_*` folders.

For the places around the village core it then added the `village_house` folder under the older buildings comment, the `wreck_tractor`, `wreck_bus`, `wreck_rotor`, `wreck_tail`, `water_tower` and `grave_cross` folders under the older props and wrecks comment, and, under comments of their own:

- Buildings: the `cabin`, `outhouse` and `hunting_stand` folders, and from the `tent` folder the small and big tent's ceiling, floor and residue and the three ceiling particles.
- Obstacles: the props of the cabin, the camps, the woods and the graveyard and an army truck: `cabin_secret_wall`, `outhouse_door`, `outhouse_toilet_paper_wall`, `fireplace`, `tent_wall`, `tent_wall_big`, `fire_pit`, `small_logs_pile`, `large_logs_pile`, `log`, `stump`, `hatchet_stump`, `clearing_boulder`, `dead_pine_tree`, `dormant_oak_tree`, `gravestone`, `urn`, `large_coffin`, `small_coffin`, `humvee` and `cobweb`. The residues of the five older wrecks are in their existing folders.

The `normal` sheet now has 1,153 frames counting `shared.txt` (1,041 before the village, 1,082 before the places around it).

**What the sheet costs.** Packed from the repository's art, the `normal` sheet fills 9 pages in each set, 2048 pixels square at 0.5x and 4096 at 1x, and the ninth is nearly full (about 2005 by 2004 pixels at 0.5x, 4010 by 4008 at 1x). The packer sizes the last page to what it holds, so a few more sprites may still fit on the ninth (it grows a little), and more open a tenth page only as large as its contents: with 30 extra obstacle sprites it was under 900 pixels square at 0.5x (packed on 1 December 2026), about 3 MB of graphics memory uncompressed (width × height × 4 bytes). Only a full tenth page would cost what a full page does, 2048 × 2048 × 4 bytes, about 16.8 MB in the low-resolution set phones use by default (see "Sprites" in `docs/ARCHITECTURE.md`) and about 67 MB at 4096 in the high-resolution set. `small_coffin`, `large_coffin` and `cobweb` are packed but the village places none of them, so they are the first frames to take out of `manifests/normal.txt` when room is needed.

No test checks the number of pages. To see it, pack the sheet the way the build does (`buildSpritesheets` in `client/vite/plugins/image-spritesheet-plugin.ts`: both resolutions, speed `slow`) and read each page's size; from `client/`, about 15 seconds:

```ts
// pages.ts, run with: bun pages.ts
import { readFileSync } from "node:fs";
import spritesheetc from "spritesheetc";
import { resolveArt } from "./vite/plugins/art-overlay";

// env: {} packs the repository's art; pass process.env to include an art overlay
const inputs = resolveArt({ sheets: ["normal"], env: {} }).sheets.get("normal")!;
const files = spritesheetc.buildSpritesheets({
    inputs: [...inputs],
    outputDir: "../.scratch/pages",
    atlasName: "normal",
    resolutions: [0.5, 1],
    speed: "slow"
});
for (const file of files) {
    const { w, h } = JSON.parse(readFileSync(`${file}.json`, "utf8")).meta.size;
    console.log(file, w, "x", h);
}
```

Delete `pages.ts` afterwards; it is not part of the repository.

New frames in this repository:

| Frame | File | What it is |
| --- | --- | --- |
| `village_church_ceiling` | `buildings/village_church/village_church_ceiling.svg` | The church roof, drawn for this project at half size (670 x 940) and placed by the `village_church` definition at scale 2. Its floor reuses `small_bunker_entrance_floor` for the stairwell, and the rest of the floor is drawn by the definition's `graphics`. |
| `wreck_car_1`, `wreck_car_2`, `wreck_car_burnt`, `wreck_van`, `wreck_helicopter` | `obstacles/<id>/<id>.svg` | Plain placeholders (a few flat rectangles) for the five wrecked-vehicle obstacles appended to `Obstacles`. Each has the size of the finished art: `wreck_car_1` and `wreck_car_burnt` 521.64 x 234.36, `wreck_car_2` 521.64 x 279.72, `wreck_van` 604.8 x 264.6, `wreck_helicopter` 907.2 x 642.6. The hand-drawn versions are in the private overlay and replace these by frame name. `replacement_file` in `docs/ASSET_MAP.csv` marks them. |

Tents and sheds are tinted, not drawn again: the tent canvas colours (`TentTints` in `common/src/definitions/buildings.ts`) multiply the grey tent roof (`#817c73`), so each value is chosen to make the roof come out in a palette colour (faded rust, olive canvas, grey-brown, khaki, light wood), and the roofs of `shed_1` to `shed_3` are moss, rust and concrete grey.

Outside the spritesheets, the menu on phones and tablets draws `client/public/img/backgrounds/menu-wide.jpg`, 1600 x 900: a village seen from above, made by `client/vite/plugins/generate-page-images.ts` from the repository's own sprites (the church, barn, hay shed and carport roofs, a pickup truck, hay bales, trees, survivors and zombies) with the middle left as ground, and stored as a JPEG of quality 70 because it sits under a dark veil. It is committed; after a change to one of those sprites, write it again with `cd client && bun vite/plugins/generate-page-images.ts` (which also rewrites `share.png`, `favicon.ico` and `menu.jpg`; see "Branding" in `docs/ARCHITECTURE.md`) and commit what changed. Only a touch screen fetches it (see "The menu on a touch device" in `docs/ARCHITECTURE.md`). The HUD gained `client/public/img/misc/zombie_icon.svg`: a white silhouette drawn for this project, the icon of the zombie-kill counter (`#zombie-kill-counter` in `client/index.html`), next to the skull of the kill counter and without alt text like its neighbours. The asset map lists only frames under `img/game/`, so it has no row for it.

The `zombie` skin uses its own `zombie_base` and `zombie_fist` frames. The `zombie_claws` melee weapon has no image of its own (`image: undefined`): it is drawn as the two fists, and the kill feed shows the `fists` frame (`killfeedFrame`).

### Wrecks, outskirts props and two more roofs

Fifteen frames drawn by hand for this repository in the style above (no overlay version exists or is needed). Obstacles are drawn at 20 pixels per game unit; the two roofs at half size, to be placed at scale 2 like `red_house_ceiling`. None of them is upstream art, so `tests/src/restylePalette.ts` skips them without being listed in `restyleHandEdited.txt`.

| Frame | File (under `obstacles/` or `buildings/`) | Size | What it is |
| --- | --- | --- | --- |
| `wreck_tractor` | `wreck_tractor/wreck_tractor.svg` | 440 x 260 | A broken-down farm tractor facing east: big rear wheels and rust-red fenders, seat and steering wheel, a narrow bonnet with a rusted patch and an exhaust stub, one flat front wheel. The body is about 19 units long and 7.6 wide at the fenders, outlined in ink 15 wide like the purchased cars; the wheels overhang it, and the `wreck_tractor` hitbox is 20.6 x 10.4. |
| `wreck_tractor_residue` | `wreck_tractor/wreck_tractor_residue.svg` | 440 x 260 | Its burnt remains in the tractor's T shape: a wide soot block over the rear axle and a narrow strip where the bonnet was, two large rear rims at the wheel positions and one small front rim. |
| `wreck_bus` | `wreck_bus/wreck_bus.svg` | 900 x 290 | A faded straw (`#b9a05c`) country bus facing east, about 43 x 12.5 units, outlined in ink 15 wide like the purchased cars: a rust-red stripe along each side, side windows with some broken out, two roof hatches and a luggage rack, a cracked windscreen, a dented front corner, rust and mud patches, dead grass and moss over the back end. |
| `wreck_bus_residue` | `wreck_bus/wreck_bus_residue.svg` | 900 x 290 | Its burnt remains, with the window frames still lying in two rows. |
| `wreck_car_1_residue`, `wreck_car_2_residue`, `wreck_car_burnt_residue` | `wreck_car_1/`, `wreck_car_2/`, `wreck_car_burnt/` | 521.64 x 234.36, 521.64 x 279.72, 521.64 x 234.36 | Burnt remains of the three cars, the body outline of each wreck at the same place in the frame, with loose panels in the car's colour (rust, olive, grey). |
| `wreck_van_residue` | `wreck_van/wreck_van_residue.svg` | 604.8 x 264.6 | Burnt remains of the van, cab bulkhead and pale panels. |
| `wreck_helicopter_residue` | `wreck_helicopter/wreck_helicopter_residue.svg` | 907.2 x 642.6 | Burnt remains of the helicopter: fuselage and boom stain over its two hitbox rectangles, rotor stubs, the cockpit frame, a skid. |
| `wreck_rotor` | `wreck_rotor/wreck_rotor.svg` | 440 x 70 | One rotor blade lying loose, bent near the tip: light steel (`#8a9093`) with an ink outline, a darker steel spar line and tip, and a steel stub with two bolts at the root, like the helicopter's own blades. |
| `wreck_tail` | `wreck_tail/wreck_tail.svg` | 360 x 150 | A landing skid torn off the helicopter (in the game "Helicopter Skid"; the frame keeps its first name): a light steel tube curving up at its east end, two struts with torn dark ends and olive clamps, and a steel wear pad on the tube. |
| `water_tower` | `water_tower/water_tower.svg` | 480 x 480 | A rust-red round tank seen from above with a heavy ink rim, a light steel conical lid with one ring, a vent at the top and a pale hatch, and rust streaks, on a square steel frame whose four legs and braces show beyond the tank; a ladder runs from the east edge over the rim to the hatch. |
| `grave_cross` | `grave_cross/grave_cross.svg` | 100 x 140 | A short pale wooden cross lying on an oval mound of dark earth. |
| `village_house_slate_ceiling` | `buildings/village_house/village_house_slate_ceiling.svg` | 651.751 x 618.75 | The red house roof's outline in grey slate, hipped, with a chimney, missing slates, a boarded hole, a metal patch and moss. |
| `village_house_ochre_ceiling` | `buildings/village_house/village_house_ochre_ceiling.svg` | 651.751 x 618.75 | The same outline in corrugated ochre sheet on a gable, with a steel ridge cap, a grey and a rust panel among the ochre ones, a vent, rust drips and a lifted corner. |

A residue lies under players and blocks nothing, so it is drawn flat: a soot stain in the wreck's outline, broken frame rails, wheel rims lying flat, a few panels and ash, and no outlined body.
