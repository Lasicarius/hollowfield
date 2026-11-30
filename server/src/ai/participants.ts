import { GameConstants, type Layer } from "@common/constants";
import { Melees, type MeleeDefinition } from "@common/definitions/items/melees";
import { Skins, type SkinDefinition } from "@common/definitions/items/skins";
import { Platform } from "@common/handshake";
import { type JoinData } from "@common/packets/joinPacket";
import { PacketType } from "@common/packets/packet";
import { pickRandomInArray } from "@common/utils/random";
import { type Vector } from "@common/utils/vector";
import { Tuning } from "../data/tuning";
import { type Game } from "../game";
import { type Player } from "../objects/player";
import { cleanUsername } from "../utils/misc";
import { versionInfo } from "../utils/net";

/*
    Creating and removing the server-controlled players: bots and zombies.

    Both are ordinary players without a socket, so movement, collision, melee,
    shooting and drawing work as for anyone. The difference is in who counts:

    - A bot is a participant. It counts towards players alive, placement, the
      kill leader and the win, exactly like a real player.
    - A zombie is never a participant. It is left out of all of those, killing
      one adds to the killer's `zombieKills` instead of `kills`, it drops nothing
      and leaves no death marker, and it never picks up loot.

    These functions only create, configure and remove them. Whatever drives them
    calls `player.processInputs()` (with `isMobile` movement, so it can walk in
    any direction and a held attack repeats), the same path a network input takes.

    Both are solo-mode only: in team modes they are refused, with one log line
    per game.
*/

/** The claws a zombie holds: the shared definition, with this server's tuned damage and cooldown. */
const zombieClaws: MeleeDefinition = Object.freeze({
    ...Melees.fromString("zombie_claws"),
    damage: Tuning.zombies.hitDamage,
    cooldown: Tuning.zombies.hitCooldown * 1000
});

const zombieSkin = Skins.definitions.find(skin => skin.zombie);
if (zombieSkin === undefined) throw new Error("No skin is marked as the zombie skin");

/** Skins a bot may wear: those a real player could choose (no hidden, role-locked or zombie skins). */
const botSkins: readonly SkinDefinition[] = Skins.definitions.filter(
    skin => !skin.hideFromLoadout && skin.rolesRequired === undefined && !skin.zombie
);

const refusedGames = new WeakSet<Game>();

function refuseOutsideSolo(game: Game, what: string): boolean {
    if (!game.isTeamMode) return false;
    if (!refusedGames.has(game)) {
        refusedGames.add(game);
        game.warn(`Not creating ${what}: zombies and bots are supported in solo mode only`);
    }
    return true;
}

/**
 * Makes `name` acceptable to `cleanUsername` without turning it into the default
 * name: printable ASCII only, at most the maximum name length.
 */
function botName(name: string): string {
    const cleaned = name.replace(/[^\x20-\x7E]/g, "").trim().slice(0, GameConstants.player.nameMaxLength).trim();
    return cleanUsername(cleaned);
}

function joinAs(game: Game, player: Player, name: string, skin: SkinDefinition): boolean {
    const join: JoinData = {
        type: PacketType.Join,
        protocolVersion: GameConstants.protocolVersion,
        platform: Platform.WebDesktop,
        // The real build id: a made-up one is refused when the server enforces the client build
        buildId: versionInfo().clientBuildId ?? "bot",
        compatible: true,
        name,
        // Analogue movement in any direction, and a held attack repeats
        isMobile: true,
        skin,
        emotes: []
    };
    game.activatePlayer(player, join);
    if (!player.joined) return false;

    player.disableInvulnerability();
    return true;
}

/**
 * Creates a zombie at an exact position, with the tuned health and claws, at the
 * tuned chase speed.
 * @returns The zombie, or `undefined` when the game cannot take one (a team mode,
 * a game that is over, or a plugin that refused it).
 */
export function spawnZombie(game: Game, at: { readonly position: Vector, readonly layer?: Layer }): Player | undefined {
    if (refuseOutsideSolo(game, "a zombie") || game.over) return;

    const zombie = game.addPlayer(undefined, at);
    if (zombie === undefined) return;

    // Before activating, so the game counts it as a zombie from the start
    zombie.isZombie = true;
    // The zombie skin cannot be chosen in a join, so it is put on afterwards
    if (!joinAs(game, zombie, "Zombie", Skins.fromString(GameConstants.player.defaultSkin))) return;

    zombie.loadout.skin = zombieSkin as SkinDefinition;

    zombie.inventory.addOrReplaceWeapon(2, zombieClaws);

    zombie.baseMaxHealth = Tuning.zombies.health;
    zombie.updateAndApplyModifiers();
    zombie.health = zombie.maxHealth;

    setZombieSpeed(zombie, Tuning.zombies.chaseSpeed);
    zombie.setDirty();

    if (!game.hadZombies) {
        game.hadZombies = true;
        // Everyone already in the game starts seeing the zombie counter (at 0)
        for (const player of game.connectedPlayers) player.dirty.zombieKills = true;
    }

    return zombie;
}

/**
 * Creates a bot: a participant with the given nickname and a skin a real player
 * could have chosen.
 * @param name The nickname. Characters outside printable ASCII are dropped and it
 * is cut to the maximum name length, so it survives the server's name check.
 * @param at An exact position; when omitted, the bot is placed wherever the map
 * spawns players.
 * @returns The bot, or `undefined` when the game cannot take one.
 */
export function spawnBot(game: Game, name: string, at?: { readonly position: Vector, readonly layer?: Layer }): Player | undefined {
    if (refuseOutsideSolo(game, "a bot") || game.over) return;

    const bot = game.addPlayer(undefined, at);
    if (bot === undefined) return;

    if (!joinAs(game, bot, botName(name), pickRandomInArray(botSkins as SkinDefinition[]))) return;
    return bot;
}

/**
 * Removes a zombie or bot from the game for good, dead or alive. Nobody is
 * credited for it: whoever hit it last gets no kill and no zombie kill. A living
 * zombie, or a bot nothing has happened to yet, disappears at once and silently;
 * any other living bot dies as a disconnect (a kill-feed line) and is taken off
 * the map on the next tick. Anyone watching a removed bot moves on to another
 * participant. Dead zombies and bots are removed on their own the tick after
 * they die, so this is only needed for unwanted living ones. Does nothing for
 * real players.
 */
export function removeAiPlayer(game: Game, player: Player): void {
    game.removeAiPlayer(player);
}

/**
 * Sets how fast a zombie (or bot) moves, as a fraction of a player's base walking
 * speed: for example `Tuning.zombies.idleSpeed` while shambling and
 * `Tuning.zombies.chaseSpeed` while chasing. Perks and items still apply on top.
 */
export function setZombieSpeed(player: Player, fraction: number): void {
    player.baseSpeed = GameConstants.player.baseSpeed * fraction;
}
