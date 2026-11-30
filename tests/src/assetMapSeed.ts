/**
 * Imported first by assetMap.ts: some definitions pick variants with Math.random() when their
 * module loads (for example hay_shed_2's ceiling), so a fixed seed keeps ASSET_MAP.csv stable.
 */
let state = 0x5eed;
Math.random = (): number => {
    // mulberry32
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
