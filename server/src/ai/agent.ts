import { GameConstants, InputActions, Layer } from "@common/constants";
import { type InputAction, type InputData } from "@common/packets/inputPacket";
import { PacketType } from "@common/packets/packet";
import { type Player } from "../objects/player";
import { type AiPlugin } from "./brain";
import { type NavPoint } from "./nav/navigation";
import { PathFollower } from "./nav/pathFollower";

/*
    What zombies and bots have in common: one player, one path follower, one
    input packet that is filled in place at every decision and handed to
    `player.processInputs`, the same path a network input takes.

    The engine keeps the last input until the next one (movement, aim and a held
    attack), so between two decisions the player carries on doing what it was told.
*/

/** A point that can be written in place; the navigation code reads `NavPoint` fields only. */
export interface MutablePoint { x: number, y: number, layer: Layer }

/** Actions that carry no data, made once and shared by every agent. */
export const Actions = {
    interact: Object.freeze({ type: InputActions.Interact }) as InputAction,
    loot: Object.freeze({ type: InputActions.Loot }) as InputAction,
    reload: Object.freeze({ type: InputActions.Reload }) as InputAction,
    cancel: Object.freeze({ type: InputActions.Cancel }) as InputAction,
    equip: [0, 1, 2, 3].map(slot => Object.freeze({ type: InputActions.EquipItem, slot }) as InputAction)
};

interface WritableInput {
    type: PacketType.Input
    movement: { up: boolean, down: boolean, left: boolean, right: boolean }
    attacking: boolean
    actions: InputAction[]
    pingSeq: number
    isMobile: true
    mobile: { moving: boolean, angle: number }
    turning: true
    rotation: number
    distanceToMouse: number
}

export abstract class Agent {
    readonly follower: PathFollower;

    /** Game time (ms) of the next decision. */
    nextDecision = 0;
    /** Whether the last decision asked to walk; for tests and the stuck watch. */
    wantsToMove = false;

    private readonly _input: WritableInput = {
        type: PacketType.Input,
        movement: { up: false, down: false, left: false, right: false },
        attacking: false,
        actions: [],
        pingSeq: 0,
        isMobile: true,
        mobile: { moving: false, angle: 0 },
        turning: true,
        rotation: 0,
        distanceToMouse: 10
    };

    /** Where the goal handed to the follower is; a new goal object is made only when it moves. */
    private _goal?: NavPoint;

    constructor(readonly brain: AiPlugin, readonly player: Player) {
        this.follower = new PathFollower(brain.navigation, player);
        this._input.rotation = player.rotation;
    }

    abstract decide(now: number): void;

    /** Called once when the agent is dropped (death, removal, game reset). */
    dispose(): void {
        this.follower.setGoal(undefined);
    }

    get goal(): NavPoint | undefined { return this._goal; }

    /**
     * Gives the follower a goal. A new point object is made only when the goal moved by more
     * than `tolerance` units or changed layer: the follower tells goals apart by identity.
     */
    setGoal(x: number, y: number, layer: Layer, tolerance = 0.75): void {
        const g = this._goal;
        if (g !== undefined && g.layer === layer && Math.abs(g.x - x) <= tolerance && Math.abs(g.y - y) <= tolerance) return;
        this._goal = { x, y, layer };
        this.follower.setGoal(this._goal);
    }

    clearGoal(): void {
        if (this._goal === undefined) return;
        this._goal = undefined;
        this.follower.setGoal(undefined);
    }

    /** Actions to send with the next `send`; emptied after each one. */
    protected get actions(): InputAction[] { return this._input.actions; }

    /**
     * Sends one input: walk in `angle` (radians; undefined stands still), face `rotation`
     * (defaults to the walking direction, else the current facing), hold the attack or not.
     */
    protected send(angle: number | undefined, attacking: boolean, rotation?: number, distanceToMouse?: number): void {
        const input = this._input;
        const moving = angle !== undefined;
        input.mobile.moving = moving;
        input.mobile.angle = angle ?? 0;
        input.attacking = attacking;
        input.rotation = rotation ?? angle ?? input.rotation;
        input.distanceToMouse = distanceToMouse ?? GameConstants.player.maxMouseDist;
        this.wantsToMove = moving;
        this.player.processInputs(input as InputData);
        input.actions.length = 0;
    }
}
