/**
 * What a game process learns about one player's connection, without touching
 * the game's byte stream: the round-trip time, measured with WebSocket ping
 * and pong control frames (browsers answer a ping by themselves), and how many
 * sends the socket could not pass on at once.
 *
 * Nothing here holds an address or anything else about the player.
 */

/** How often each game socket is pinged, in ms. */
export const linkPingIntervalMs = 5000;

/** Pings waiting for their pong at most; an older one is forgotten. */
const maxOutstanding = 4;

/** Round-trip samples kept per connection (the newest), about an hour at one every 5 s. */
const maxSamples = 720;

interface Pingable {
    ping(data?: string | Bun.BufferSource): number
}

export class LinkStats {
    private _tag = 0;
    /** Sent pings by tag, with the time they left */
    private readonly _outstanding = new Map<number, number>();
    private readonly _samples: number[] = [];
    private _samplesAt = 0;

    /** Sends whose data the socket queued because the client reads slower than it is sent (backpressure) */
    queued = 0;
    /** Sends the socket dropped */
    dropped = 0;

    /** Sends a ping control frame carrying a tag of four bytes. */
    ping(socket: Pingable): void {
        this._tag = (this._tag + 1) >>> 0;
        const payload = new Uint8Array(4);
        new DataView(payload.buffer).setUint32(0, this._tag);
        if (this._outstanding.size >= maxOutstanding) {
            const oldest = this._outstanding.keys().next().value;
            if (oldest !== undefined) this._outstanding.delete(oldest);
        }
        this._outstanding.set(this._tag, performance.now());
        try {
            socket.ping(payload);
        } catch {
            this._outstanding.delete(this._tag);
        }
    }

    /** A pong arrived: if it answers one of our pings, its round trip is a sample. */
    pong(data: Uint8Array | undefined): void {
        if (data === undefined || data.byteLength !== 4) return;
        const tag = new DataView(data.buffer, data.byteOffset, 4).getUint32(0);
        const sentAt = this._outstanding.get(tag);
        if (sentAt === undefined) return;
        this._outstanding.delete(tag);
        const sample = performance.now() - sentAt;
        if (this._samples.length < maxSamples) {
            this._samples.push(sample);
        } else {
            this._samples[this._samplesAt] = sample;
            this._samplesAt = (this._samplesAt + 1) % maxSamples;
        }
    }

    /** Number of round-trip samples taken. */
    get sampleCount(): number {
        return this._samples.length;
    }

    /** The median round trip in whole milliseconds, or undefined before the first pong. */
    medianMs(): number | undefined {
        const count = this._samples.length;
        if (count === 0) return undefined;
        const sorted = [...this._samples].sort((a, b) => a - b);
        const middle = Math.floor(count / 2);
        const median = count % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
        return Math.round(median);
    }

    /**
     * Counts the result of one `send`: Bun returns the bytes sent, -1 when it
     * queued the data (backpressure) and 0 when it dropped it.
     */
    noteSend(result: number): void {
        if (result === -1) this.queued++;
        else if (result === 0) this.dropped++;
    }
}
