import { GameConstants } from "../constants";
import { Badges, type BadgeDefinition } from "../definitions/badges";
import { Emotes, type EmoteDefinition } from "../definitions/emotes";
import { type SkinDefinition } from "../definitions/items/skins";
import { Loots } from "../definitions/loots";
import { BUILD_ID_MAX_LENGTH, PLAYER_TOKEN_MAX_LENGTH, type Platform, readShortAscii, writeShortAscii } from "../handshake";
import { Packet, PacketType } from "./packet";

export interface JoinData {
    readonly type: PacketType.Join

    // --- Frozen prefix: present and identical in every protocol version ---
    readonly protocolVersion: number
    readonly platform: Platform
    readonly buildId: string

    /**
     * False when the sender's protocol version is not ours. Nothing after the
     * prefix was decoded in that case, so no other field may be read.
     */
    readonly compatible: boolean

    // --- Version-specific body ---
    /** Server-issued anonymous identity token, if the client has one. */
    readonly playerToken?: string
    readonly name: string
    readonly isMobile: boolean

    readonly skin: SkinDefinition
    readonly badge?: BadgeDefinition

    readonly emotes: ReadonlyArray<EmoteDefinition | undefined>
}

// The protocol version and the compatibility flag are set by the packet itself;
// use this type when creating an object for use by a JoinPacket
export type JoinPacketCreation = Omit<JoinData, "protocolVersion" | "compatible">;

/*
    Wire layout. The first three fields are the frozen prefix: every client we
    ever ship, in any shell, sends them first and in this encoding, so a server
    can always tell which version it is talking to before it tries to decode
    anything else. Never reorder, resize or insert before them.

        uint16   protocolVersion
        uint8    platform           (Platform enum)
        uint8+n  buildId            (length byte, then ASCII)
        ---- everything below may change between protocol versions ----
        2 bytes  flags              (isMobile, hasBadge, emote slots 0-7)
        uint8+n  playerToken        (length byte, then ASCII; length 0 = none)
        name, skin, badge?, emotes
*/
export const JoinPacket = new Packet<JoinPacketCreation, JoinData>(PacketType.Join, {
    serialize(stream, data) {
        stream.writeUint16(GameConstants.protocolVersion);
        stream.writeUint8(data.platform);
        writeShortAscii(stream, data.buildId, BUILD_ID_MAX_LENGTH);

        const emotes = data.emotes;
        const hasBadge = data.badge !== undefined;
        stream.writeBooleanGroup2(
            data.isMobile,
            hasBadge,
            emotes[0] !== undefined,
            emotes[1] !== undefined,
            emotes[2] !== undefined,
            emotes[3] !== undefined,
            emotes[4] !== undefined,
            emotes[5] !== undefined,
            emotes[6] !== undefined,
            emotes[7] !== undefined
        );

        writeShortAscii(stream, data.playerToken ?? "", PLAYER_TOKEN_MAX_LENGTH);
        stream.writePlayerName(data.name);

        Loots.writeToStream(stream, data.skin);

        if (hasBadge) {
            Badges.writeToStream(stream, data.badge);
        }

        for (let i = 0; i < 8; i++) {
            const emote = emotes[i];
            if (emote === undefined) continue;
            Emotes.writeToStream(stream, emote);
        }
    },

    deserialize(stream, data) {
        data.protocolVersion = stream.readUint16();
        data.platform = stream.buffer.byteLength > stream.index ? stream.readUint8() : 0;
        data.buildId = readShortAscii(stream, BUILD_ID_MAX_LENGTH);

        if (data.protocolVersion !== GameConstants.protocolVersion) {
            // The rest of the message was laid out by another protocol version.
            // Decoding it would read garbage or run off the end of the buffer,
            // so skip it and let the receiver answer with a version mismatch.
            data.compatible = false;
            stream.index = stream.buffer.byteLength;
            return;
        }
        data.compatible = true;

        const [
            isMobile,
            hasBadge,
            ...emotes
        ] = stream.readBooleanGroup2();
        data.isMobile = isMobile;

        const playerToken = readShortAscii(stream, PLAYER_TOKEN_MAX_LENGTH);
        if (playerToken) data.playerToken = playerToken;

        data.name = stream.readPlayerName().split(/<[^>]+>/g).join("").trim(); // Regex strips out HTML

        data.skin = Loots.readFromStream(stream);

        if (hasBadge) {
            data.badge = Badges.readFromStream(stream);
        }

        data.emotes = new Array(8);
        for (let i = 0; i < 8; i++) {
            if (!emotes[i]) continue;
            data.emotes[i] = Emotes.readFromStream(stream);
        }
    }
});
