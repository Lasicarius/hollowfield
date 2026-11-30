declare global {
    interface Element {
        requestFullscreen: (options?: FullscreenOptions) => Promise<void>
        webkitRequestFullScreen?: (options?: FullscreenOptions) => Promise<void>
        webkitRequestFullscreen?: (options?: FullscreenOptions) => Promise<void>
    }
}

type FullscreenMethod = (this: Element, options?: FullscreenOptions) => Promise<void> | undefined;

/**
 * The page's way to go fullscreen, if it has one. An iPhone has none (in Safari or in an
 * app's web view): there the methods are missing altogether.
 */
function fullscreenMethod(): FullscreenMethod | undefined {
    const elem = document.documentElement as Partial<Pick<Element, "requestFullscreen" | "webkitRequestFullScreen" | "webkitRequestFullscreen">>;
    if (document.fullscreenEnabled === false) return undefined;
    for (const method of [elem.requestFullscreen, elem.webkitRequestFullscreen, elem.webkitRequestFullScreen]) {
        if (typeof method === "function") return method as FullscreenMethod;
    }
    return undefined;
}

export function canRequestFullscreen(): boolean {
    return fullscreenMethod() !== undefined;
}

export function requestFullscreen(): void {
    const method = fullscreenMethod();
    if (method === undefined) return;
    try {
        // Older WebKit returns nothing instead of a promise
        void method.call(document.documentElement)?.catch(() => { /* refused, e.g. without a user gesture */ });
    } catch {
        // Some browsers throw instead of rejecting
    }
}

export function formatDate(seconds: number): string {
    const date = new Date(seconds * 1000);
    let timeString = "";
    const minutes = date.getMinutes();
    if (minutes > 0) timeString += `${minutes}m`;
    timeString += `${date.getSeconds()}s`;

    return timeString;
}

export function humanDate(timestamp: number | string | Date): string {
    return new Date(timestamp).toLocaleDateString("default", {
        month: "long",
        day: "numeric",
        year: "numeric"
    });
}

export function stringify(val: unknown): string {
    switch (typeof val) {
        case "string":
        case "number":
        case "undefined":
        case "object":
        case "boolean": return String(val);
        case "bigint": return `${val}n`;
        case "symbol": return val.toString();
        case "function": return `function ${val.name}(${Array.from({ length: val.length }, (_, i) => `arg${i}`).join(", ")}) -> any`;
    }
}

export function html(a: TemplateStringsArray, ...b: ReadonlyArray<string | number | bigint | null | undefined>): string {
    let buffer = "";
    const length = a.length;
    for (let i = 0; i < length; i++) {
        buffer += (a[i] ?? "") + (b[i] ?? "");
    }
    return buffer;
}

export const allowedTags = Object.freeze([
    // Headings
    "h1", "h2", "h3", "h4", "h5", "h6",

    // Text stuff
    "blockquote", "p", "pre", "span",

    // List stuff
    "li", "ol", "ul",

    // Inline elements
    "a", "em", "b", "bdi", "br", "cite", "code", "del", "ins",
    "kbd", "mark", "q", "s", "samp", "small", "span", "strong",
    "sub", "sup", "time", "u", "var",

    // Detail & summary
    "details", "summary",

    // Table stuff
    "caption", "col", "colgroup", "table", "tbody", "td", "tfoot",
    "th", "thead", "tr"
]);

export function sanitizeHTML(
    message: string,
    opts?: {
        readonly strict: boolean
        readonly escapeSpaces?: boolean
        readonly escapeNewLines?: boolean
    }
): string {
    return message.replace(
        /<\/?.*?>/g,
        match => !opts?.strict && allowedTags.includes(
            match.replace(/<\/?|>/g, "").split(" ")[0]
        )
            ? match
            : match
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
    ).replace(
        / {2,}/g,
        match => opts?.escapeSpaces
            ? match.replace(/ /g, "&nbsp;")
            : match
    ).replace(
        /\n/g,
        match => opts?.escapeNewLines
            ? "<br>"
            : match
    );
}
