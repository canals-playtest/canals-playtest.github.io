// Moves as plain data. Every change a player makes to the game is one of
// these, so the same move can be made on this device or sent over the network
// to the device that hosts an online game, which applies it for everyone.
//
//   { type: "play", play: uid, discards: [uid] }   play a card (cards are numbered), discarding to boost it
//   { type: "commit", uid, n }                     commit to a card and a number of discards (rule commit "dial"),
//   { type: "commit", uid, paw: true }             or to forage; `seat` names whose, as they may come in any order
//   { type: "withdraw", seat }                     take a commitment back while others still choose
//   { type: "dial", by: 1 | -1 }                   turn your dial by one, for a pearl, before you play
//   { type: "dig", edge }                          dig the border `edge` ("q,r|q,r")
//   { type: "build", hex, kind }                   build a building of type `kind`
//   { type: "buy", slot }                          buy the market card in `slot`
//   { type: "gift", slot }                         take a market card that comes free with one just hired
//   { type: "home", slot }                         send a market card home to pay a boost
//   { type: "follow", slot }                       do a market card's first line, then send it home
//   { type: "mark", slot, token }                  lay a mark on a market card, face down
//   { type: "seat", slot }                         open a lodge seat a card just hired gives you
//   { type: "trash", uid, from: "hand"|"discard" }
//   { type: "pearl", kind: "money"|"redraw"|"action", uid }
//   { type: "end" }                                end the turn
//   { type: "pass" }                               end the turn with an empty hand
//   { type: "harbour", hex }                       choose a harbour in the harbour draft
import * as E from "./engine.js";

const fail = (reason) => ({ ok: false, reason });

/** Check that `cmd` is a well-formed move; the engine checks it is legal. */
export function validCommand(cmd) {
  if (!cmd || typeof cmd !== "object") return false;
  const str = (v) => typeof v === "string" && v.length < 64;
  const int = (v) => Number.isInteger(v) && v >= 0 && v < 100000;
  const card = int;   // cards in play are numbered
  switch (cmd.type) {
    case "play": return card(cmd.play) && Array.isArray(cmd.discards) && cmd.discards.length < 12 && cmd.discards.every(card)
      && (cmd.board === undefined || cmd.board === null || str(cmd.board));
    case "withdraw": return int(cmd.seat);
    case "commit": return card(cmd.uid) && (cmd.seat === undefined || int(cmd.seat)) && (cmd.paw === true ? cmd.n === undefined : cmd.paw === undefined && int(cmd.n));
    case "dial": return cmd.by === 1 || cmd.by === -1;
    case "dig": return str(cmd.edge);
    case "build": return str(cmd.hex) && (cmd.kind === undefined || str(cmd.kind)) && (cmd.slot === undefined || str(cmd.slot));
    case "buy": return int(cmd.slot) && (cmd.top === undefined || typeof cmd.top === "boolean");
    case "gift": case "home": case "follow": return int(cmd.slot);
    case "mark": return int(cmd.slot) && Object.hasOwn(E.MARKS, String(cmd.token));
    case "seat": return str(cmd.slot);
    case "forage": return cmd.uid === "hand" || card(cmd.uid);
    case "trash": return card(cmd.uid) && (cmd.from === "hand" || cmd.from === "discard");
    case "pearl": return ["money", "redraw", "action", "reserve", "secondwind"].includes(cmd.kind)
      && (cmd.kind === "reserve" ? int(cmd.uid) : cmd.uid === undefined || cmd.uid === null || card(cmd.uid));
    case "end": case "pass": return true;
    case "harbour": return str(cmd.hex);
    case "startTech": return str(cmd.slot);
    default: return false;
  }
}

/**
 * Apply a move to `state` in place. Returns { ok, reason, ended, reveals }:
 * `ended` when the turn passed to the next player, `reveals` when the move
 * showed hidden information (a new market card, a drawn card), so it can't be
 * undone.
 */
export function applyCommand(state, cmd) {
  if (!validCommand(cmd)) return fail("not a move");
  if (state.over) return fail("the game is over");
  let res, reveals = false, ended = false;
  switch (cmd.type) {
    case "play": res = E.playCard(state, cmd.play, cmd.discards, cmd.board || null); reveals = !!state.turn?.effects?.drawNow; break;   // cards drawn at once
    case "commit": res = E.commit(state, cmd.paw ? { uid: cmd.uid, paw: true } : { uid: cmd.uid, n: cmd.n }, cmd.seat); ended = res.ok; reveals = true; break;
    case "withdraw": res = E.withdraw(state, cmd.seat); reveals = true; break;
    case "dial": res = E.turnDial(state, cmd.by); break;
    case "dig": res = E.dig(state, cmd.edge); break;
    case "harbour": res = E.chooseHarbour(state, cmd.hex); ended = res.ok; break;
    case "startTech": res = E.chooseStartTech(state, cmd.slot); ended = res.ok; break;
    case "build": res = E.build(state, cmd.hex, cmd.kind, cmd.slot); break;
    case "buy": res = E.buy(state, cmd.slot, !!cmd.top); reveals = true; break;
    case "gift": res = E.takeGift(state, cmd.slot); reveals = true; break;
    case "home": res = E.sendHome(state, cmd.slot); reveals = true; break;
    case "follow": res = E.follow(state, cmd.slot); reveals = true; break;
    case "mark": reveals = !!state.marks?.[E.marketCards(state)[cmd.slot]]; res = E.mark(state, cmd.slot, cmd.token); break;   // another's mark turned up
    case "seat": res = E.openSeat(state, cmd.slot); break;
    case "trash": res = E.trash(state, cmd.uid, cmd.from); break;
    case "pearl": res = E.spendPearl(state, cmd.kind, cmd.uid); reveals = cmd.kind === "redraw" || cmd.kind === "reserve"; break;
    case "end": case "pass": case "forage": {
      const me = E.currentPlayer(state);
      // pass and forage end the turn themselves
      res = cmd.type === "pass" ? E.pass(state) : cmd.type === "forage" ? E.forage(state, cmd.uid) : E.endTurn(state);
      if (res.ok) { me.seen = state.log.length; ended = true; }       // their next recap starts here
      break;
    }
  }
  return res.ok ? { ok: true, ended, reveals } : { ok: false, reason: res.reason };
}
