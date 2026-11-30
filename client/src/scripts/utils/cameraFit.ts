/**
 * How much closer the camera sits on a touch device than on a desktop.
 *
 * The camera shows the same stretch of the map on every screen (twice the scope's zoom level
 * across the longer side), so on a phone, whose screen is a third as wide as a laptop's,
 * everything is drawn a third of the size: a player is under 5 mm across. On touch devices the
 * view is therefore magnified by a setting: 1 is the same view as a desktop, 1.25 draws everything
 * a quarter larger and shows correspondingly less of the map. The server keeps sending what the
 * scope covers, so a magnified view only draws less of it.
 *
 * A large touch screen needs none of this: the setting applies in full up to a short side of
 * 430 CSS pixels (phones) and fades to nothing at 768 (tablets).
 */

/** The same view as a desktop */
export const CAMERA_ZOOM_MIN = 1;
/** The closest the setting goes: beyond this too little of the map is left on a wide phone */
export const CAMERA_ZOOM_MAX = 1.6;
/** Short side, in CSS pixels, up to which the setting applies in full */
export const PHONE_SHORT_SIDE = 430;
/** Short side from which the setting no longer applies */
export const TABLET_SHORT_SIDE = 768;

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

/**
 * The factor the camera's scale is multiplied by on a touch device.
 * @param setting The player's setting (`mb_camera_zoom`)
 * @param shortSide The shorter side of the screen in CSS pixels
 */
export function touchCameraMagnification(setting: number, shortSide: number): number {
    if (!Number.isFinite(setting) || !Number.isFinite(shortSide)) return 1;
    const wanted = clamp(setting, CAMERA_ZOOM_MIN, CAMERA_ZOOM_MAX);
    const share = clamp((TABLET_SHORT_SIDE - shortSide) / (TABLET_SHORT_SIDE - PHONE_SHORT_SIDE), 0, 1);
    return 1 + (wanted - 1) * share;
}
