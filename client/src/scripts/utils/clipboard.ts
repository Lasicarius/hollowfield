/**
 * Copies text to the clipboard from a tap.
 *
 * Browsers only allow a copy while they still count the tap as the reason for it.
 * Safari requires the clipboard call to start inside the tap's own handler, even when
 * the text is not known yet; it accepts a clipboard item whose content is a promise.
 * So call this synchronously from the handler, with the text or a promise of it:
 *
 *   1. a clipboard item built on the promise (Safari, Chromium, recent Firefox);
 *   2. `writeText` once the text is known (Chromium allows it for a while after the tap);
 *   3. a hidden text field and the old copy command.
 *
 * Resolves to whether the text reached the clipboard. A rejected promise copies
 * nothing and resolves to false, so a link that never came into being is never copied.
 */
export function copyText(text: string | Promise<string>): Promise<boolean> {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard as Clipboard | undefined;

    // Started before anything is awaited, so it still counts as part of the tap
    let viaItem: Promise<boolean> | undefined;
    if (typeof text !== "string" && clipboard?.write !== undefined && typeof ClipboardItem !== "undefined") {
        try {
            const blob = text.then(value => new Blob([value], { type: "text/plain" }));
            // A rejection is handled by the fallbacks below; keep it from being reported twice
            blob.catch(() => { /* see above */ });
            viaItem = clipboard.write([new ClipboardItem({ "text/plain": blob })]).then(() => true, () => false);
        } catch {
            viaItem = undefined; // promise content not supported here
        }
    }

    return (async() => {
        if (viaItem !== undefined && await viaItem) return true;

        let value: string;
        try {
            value = await text;
        } catch {
            return false;
        }

        if (clipboard?.writeText !== undefined) {
            try {
                await clipboard.writeText(value);
                return true;
            } catch {
                // not allowed (no secure context, or too long after the tap)
            }
        }

        return copyWithCommand(value);
    })();
}

function copyWithCommand(value: string): boolean {
    if (typeof document === "undefined") return false;
    const field = document.createElement("textarea");
    field.value = value;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    field.style.pointerEvents = "none";
    document.body.appendChild(field);
    try {
        field.select();
        // Deprecated, but the only way left in an insecure context (a phone reaching a laptop by its address)
        return document.execCommand("copy");
    } catch {
        return false;
    } finally {
        field.remove();
    }
}
