import { type Player } from "../objects/player";
import { Agent } from "./agent";

/** A bot: a participant driven by the controller. */
export class BotAgent extends Agent {
    hitBy(_attacker: Player, _now: number): void { /* filled in below */ }

    decide(_now: number): void {
        this.send(undefined, false);
    }
}
