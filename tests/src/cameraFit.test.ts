import { describe, expect, test } from "bun:test";
import { CAMERA_ZOOM_MAX, PHONE_SHORT_SIDE, TABLET_SHORT_SIDE, touchCameraMagnification } from "../../client/src/scripts/utils/cameraFit";

describe("camera magnification on touch devices", () => {
    test("a phone gets the setting in full", () => {
        expect(touchCameraMagnification(1.25, 390)).toBeCloseTo(1.25, 10);
        expect(touchCameraMagnification(1.25, 295)).toBeCloseTo(1.25, 10);
        expect(touchCameraMagnification(1.25, PHONE_SHORT_SIDE)).toBeCloseTo(1.25, 10);
    });

    test("a setting of 1 is the desktop view on every screen", () => {
        for (const side of [295, 390, 430, 600, 768, 1024]) {
            expect(touchCameraMagnification(1, side)).toBe(1);
        }
    });

    test("a tablet gets none of it, and the sizes between fade evenly", () => {
        expect(touchCameraMagnification(1.5, TABLET_SHORT_SIDE)).toBe(1);
        expect(touchCameraMagnification(1.5, 1024)).toBe(1);
        const half = (PHONE_SHORT_SIDE + TABLET_SHORT_SIDE) / 2;
        expect(touchCameraMagnification(1.5, half)).toBeCloseTo(1.25, 10);
        // never larger on a bigger screen
        let last = Infinity;
        for (let side = 300; side <= 900; side += 20) {
            const value = touchCameraMagnification(1.5, side);
            expect(value).toBeLessThanOrEqual(last);
            last = value;
        }
    });

    test("the setting is kept inside its range", () => {
        expect(touchCameraMagnification(5, 390)).toBeCloseTo(CAMERA_ZOOM_MAX, 10);
        expect(touchCameraMagnification(0.2, 390)).toBe(1);
        expect(touchCameraMagnification(-3, 390)).toBe(1);
    });

    test("a value that is not a number changes nothing", () => {
        expect(touchCameraMagnification(Number.NaN, 390)).toBe(1);
        expect(touchCameraMagnification(1.25, Number.NaN)).toBe(1);
        expect(touchCameraMagnification(Number.POSITIVE_INFINITY, 390)).toBe(1);
    });
});
