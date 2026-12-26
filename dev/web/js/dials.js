// A bot that guesses at the others when it commits (rule commit "dial",
// docs/length-and-dials.md 3): the greedy bot otherwise. In a few worlds it
// cannot tell from the real one, it lets every rival commit as the greedy bot
// would, tries each of its own commitments against theirs, plays the round on in
// the order the dials give until its turn comes, and keeps the one worth most
// then. So it sees when a card or a site will be gone, and when a
// lower dial is worth acting sooner.
import * as E from "./engine.js";
import { greedyTurn, bestPlay, asCommitment, boostChoices, makeRng } from "./agents.js";
import { sampleWorld } from "./projects.js";
import { noDiscards } from "./notation.js";

const FAST = { fast: true };

/** The seat on turn sits this one out (a blind guess). */
const skip = (g) => { g.orderAt++; g.current = g.order[g.orderAt]; };

export class GuessingBot {
  constructor(name = "greedy-guess", seed = 1, opts = {}) {
    this.name = name;
    this.o = { worlds: 2, memory: "regular", blind: false, ...opts };   // blind: rivals do nothing (for comparison)
    this.rng = makeRng(seed);
    this.tally = { commits: 0, changed: 0 };   // how often guessing changed what it would have committed to
  }

  /** Every commitment open to the seat, one for each design and number that could be meant. */
  options(st) {
    const hand = E.currentPlayer(st).hand, seen = new Set(), out = [];
    for (const uid of hand) for (const disc of boostChoices(st, uid, hand.filter((u) => u !== uid))) {
      const c = { uid, n: noDiscards(E.def(st, uid)) ? 0 : disc.length }, k = `${st.cards[uid]}|${c.n}`;
      if (!seen.has(k)) { seen.add(k); out.push(c); }
    }
    return out;
  }

  choose(st) {
    const me = st.current, plain = asCommitment(st, bestPlay(E.asIfTurn(st, me), null, FAST));
    if (plain.paw) return plain;
    const cands = this.options(st).map((c) => ({ c, v: 0 }));
    for (let w = 0; w < this.o.worlds; w++) {
      const world = sampleWorld(st, me, this.o.memory, Math.floor(this.rng() * 4294967296));
      const theirs = world.players.map((p, i) => (i === me || !p.hand.length ? null : asCommitment(E.asIfTurn(world, i), bestPlay(E.asIfTurn(world, i), null, FAST))));
      for (const x of cands) {
        const g = E.cloneState(world);
        E.turnUp(g, theirs.map((c, i) => (i === me ? x.c : c)));
        // The others act until its own turn comes; then the commitment is worth
        // what the greedy bot would reckon it to be there, by the same measure.
        while (g.current !== me) { if (this.o.blind) skip(g); else greedyTurn(g, null, null, FAST); }
        x.v += bestPlay(g, null, FAST).v;
      }
    }
    const same = (a) => st.cards[a.uid] === st.cards[plain.uid] && a.n === plain.n;
    const base = cands.find((x) => same(x.c)), best = cands.reduce((a, b) => (b.v > a.v ? b : a));
    this.tally.commits++;
    // Its plain choice stands unless another does better on the same worlds.
    if (!base || best.v > base.v + 0.5 * this.o.worlds) { if (!same(best.c)) this.tally.changed++; return best.c; }
    return plain;
  }

  playTurn(st) { return st.turn?.phase === "commit" ? E.commit(st, this.choose(st)) : greedyTurn(st, null, null, FAST); }
}

/**
 * What another bot would commit to: it takes its whole turn in a copy where
 * nobody has committed, and the card and the number it used are read back.
 * `turn(view)` plays that turn (the table's Strong seat: the planner).
 */
export function commitmentOf(st, turn) {
  const view = E.asIfTurn(st, st.current), hand = [...E.currentPlayer(st).hand];
  view.quiet = false;
  turn(view);
  const rec = view.history[0], uid = hand.find((u) => st.cards[u] === rec?.card);
  if (uid === undefined) return { uid: hand[0], paw: true };   // it foraged
  return { uid, n: noDiscards(E.def(st, uid)) ? 0 : Math.min(rec.discards, hand.length - 1) };
}

/** The planner's choice of card and number, the greedy bot's hand in carrying it out. */
export class PlanningCommitter {
  constructor(name, planner) { this.name = name; this.planner = planner; }
  playTurn(st) {
    if (st.turn?.phase === "commit") return E.commit(st, commitmentOf(st, (view) => this.planner.playTurn(view)));
    return greedyTurn(st, null, null, FAST);
  }
}
