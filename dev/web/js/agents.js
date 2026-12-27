// Computer players for quick checks in JS. Pure functions over engine state, no
// DOM — used by web/test/sim.mjs. The research simulator is the Python one in
// sim/ (docs/simulation.md); these are cheaper and play the same rules.
//
//   random — plays a random card, random legal discards, random legal actions.
//            A floor: anything a card set does well here, it does without skill.
//            Under the rule commit "dial" both commit first and keep to it; greedy
//            chooses as if it were its turn, and does not guess at the others
//            (web/js/dials.js has a bot that does).
//   greedy — one-turn lookahead: tries each card and boost option, takes actions
//            by simple priorities, keeps the best-scoring result. Digs toward
//            whatever the network can open that is worth most to it: Reach,
//            discoveries, building sites and key tiles.
//
// greedyTurn also takes an `intent` (web/js/projects.js): places to make for,
// buildings and card colours wanted, shells to keep, and a value for progress.
// Without one it plays exactly as before.

import * as E from "./engine.js";
import { legalDiscards, parseEffects, hasColour, noDiscards } from "./notation.js";

/**
 * What an unclaimed site token on hk is worth to whoever builds there, in
 * rough VP (`left`: 0..1, how much game remains for income to pay).
 */
export function tokenValue(s, hk, left) {
  const tok = s.tokens?.[hk];
  if (!tok || s.tokenClaimed?.[hk] !== undefined) return 0;
  const per = { money: 0.3, income: 1.0 * left * 3, dig: 1, build: 1, buy: 1, trashAny: 0.8, trashHand: 0.6, trashDiscard: 0.6, pearl: 0.8, extraDraw: 0.5 };
  return parseEffects(tok.code).reduce((a, x) => a + (per[x.kind] ?? 0.5) * x.n, 0);
}

/**
 * A seeded random number generator (mulberry32, as the engine's shuffles).
 * It was a plain LCG, whose first draws from consecutive seeds were
 * correlated: seats and pools picked by seed g, g+1, ... were biased.
 */
export function makeRng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    let t = (s = (s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Every way to take some of these cards, the same designs once. */
function choices(s, uids) {
  const seen = new Set(), out = [];
  for (let m = 1; m < 1 << Math.min(uids.length, 7); m++) {
    const ds = uids.filter((_, i) => m & (1 << i)), k = ds.map((u) => s.cards[u]).sort().join("|");
    if (!seen.has(k)) { seen.add(k); out.push(ds); }
  }
  return out;
}

/** Discard choices that legally pay a card's boost: [] plus one representative per legal count. */
export function boostChoices(s, uid, rest) {
  const d = E.def(s, uid), bc = d.boostCost;
  const cheapest = [...rest].sort((a, b) => E.def(s, a).cost - E.def(s, b).cost);
  const out = [[]];
  // When it matters which cards go (one lends, or the boost counts a kind), every choice of designs.
  if ((bc.kind === "threshold" || bc.kind === "scalar" || bc.kind === "colour" || bc.kind === "friend") && (d.boost.some((e) => e.of) || rest.some((u) => E.def(s, u).lends))) {
    return [[], ...choices(s, cheapest)].filter((ds) => legalDiscards(d, ds.map((u) => E.def(s, u))));
  }
  if (bc.kind === "threshold" && rest.length >= bc.n) out.push(cheapest.slice(0, bc.n));
  if (bc.kind === "scalar") for (let n = 1; n <= rest.length; n++) out.push(cheapest.slice(0, n));
  if (bc.kind === "colour") { const c = cheapest.find((u) => hasColour(E.def(s, u), bc.role)); if (c) out.push([c]); }
  if (bc.kind === "friend") { const c = cheapest.find((u) => E.def(s, u).kind === bc.of); if (c) out.push([c]); }
  if (bc.kind === "pair") {          // two other cards at once: every pair of designs, or the one there is
    const seen = new Set();
    for (let i = 0; i < rest.length; i++) for (let j = i + 1; j < rest.length; j++) {
      const k = [s.cards[rest[i]], s.cards[rest[j]]].sort().join("|");
      if (!seen.has(k)) { seen.add(k); out.push([rest[i], rest[j]]); }
    }
    if (rest.length === 1) out.push([rest[0]]);
  }
  return out.filter((ds) => legalDiscards(d, ds.map((u) => E.def(s, u))));
}

// --------------------------------------------------------------------------- //
// random
// --------------------------------------------------------------------------- //

export function randomTurn(s, rnd) {
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  if (s.turn?.phase === "harbour") return E.chooseHarbour(s, pick(E.draftChoices(s)));
  if (s.turn?.phase === "startTech") return E.chooseStartTech(s, pick(E.startTechChoices(s)));
  if (s.turn?.phase === "commit") {
    const hand = E.currentPlayer(s).hand, uid = pick(hand);
    if (rnd() < 0.05 && E.canCommit(s, { uid, paw: true }).ok) return E.commit(s, { uid, paw: true });
    return E.commit(s, { uid, n: noDiscards(E.def(s, uid)) ? 0 : Math.floor(rnd() * hand.length) });
  }
  const p = E.currentPlayer(s), held = E.heldTo(s);
  if (!p.hand.length) return E.pass(s);
  if (held?.paw) return E.forage(s, held.uid);
  if (held) {
    if (rnd() < 0.2) E.turnDial(s, rnd() < 0.5 ? 1 : -1);
    E.playCard(s, held.uid, pick(heldChoices(s, held.uid, p.hand.filter((u) => u !== held.uid), E.heldTo(s).n)));
  } else if (rnd() < 0.05 && E.canForage(s, "hand").ok) return E.forage(s, rnd() < 0.5 ? "hand" : pick(p.hand));
  else {
    const uid = pick(p.hand);
    E.playCard(s, uid, pick(boostChoices(s, uid, p.hand.filter((u) => u !== uid))));
  }
  for (let guard = 0; guard < 20; guard++) {
    const opts = [];
    for (const ek of Object.keys(s.board.edges)) if (E.canDig(s, ek).ok) opts.push(() => E.dig(s, ek));
    for (const hk of Object.keys(s.board.hexes)) for (const bt of s.buildingTypes) if (E.canBuild(s, hk, bt.id).ok) opts.push(() => E.build(s, hk, bt.id));
    E.marketCards(s).forEach((_, i) => E.canTakeGift(s, i).ok && opts.push(() => E.takeGift(s, i)));
    for (const x of E.seatChoices(s)) opts.push(() => E.openSeat(s, x));
    if (s.turn.pool.home > 0 || s.turn.pool.follow > 0 || s.turn.pool.mark > 0) E.marketCards(s).forEach((_, i) => {
      if (E.canSendHome(s, i).ok) opts.push(() => E.sendHome(s, i));
      if (E.canFollow(s, i).ok) opts.push(() => E.follow(s, i));
      for (const x of E.tokensOf(p)) if (E.canMark(s, i, x).ok) opts.push(() => E.mark(s, i, x));
    });
    E.marketCards(s).forEach((_, i) => E.canBuy(s, i).ok && opts.push(() => E.buy(s, i, rnd() < 0.3 && E.canBuy(s, i, true).ok)));
    for (const u of p.discard) if (E.canTrash(s, u, "discard").ok && rnd() < 0.3) opts.push(() => E.trash(s, u, "discard"));
    if (!opts.length) break;
    pick(opts)();
  }
  return E.endTurn(s);
}

// --------------------------------------------------------------------------- //
// greedy
// --------------------------------------------------------------------------- //

/** Greedy tuning. `lookahead`: furthest target, in digs along borders, worth steering toward. */
export const GREEDY_TUNING = { lookahead: 6, hubWorth: 20, remoteDig: 2 };  // lookahead: digs along borders

/** What reaching hex hk is worth to the current player, in rough VP. */
export function hexWorth(s, hk, counts) {
  const h = s.board.hexes[hk], cfg = s.config;
  let w = 0;
  if (!h.shore && cfg.networkScore === "reach") w += Math.max(0.5, counts.buy) * E.hexReach(s, hk);
  if (h.bonus && s.claimed[hk] === undefined) w += 4;
  if (h.slots > (s.buildings[hk] || []).length && s.board.terrain[h.terrain].buildable) {
    w += 0.4 * (Math.max(0.5, counts.dig) * cfg.vpPerBuilding + cfg.incomePerBuilding);
    if (h.isKey) w += Math.max(0.5, counts.special) * cfg.vpPerKey * 0.6 * E.villageKeys(s, hk);
  }
  if (cfg.networkScore === "crossings" && s.hubs.includes(hk) && !s.crossings.some((c) => c.hub === hk)) w += GREEDY_TUNING.hubWorth;
  return w;
}

/** Borders that meet each border at a corner: the moves a canal can make next. Kept per board. */
const GRAPHS = new WeakMap();
export function borderGraph(s) {
  let adj = GRAPHS.get(s.board);
  if (adj) return adj;
  const byCorner = {};
  adj = {};
  for (const ek of Object.keys(s.board.edges)) for (const c of E.edgeCorners(ek)) (byCorner[c] ||= []).push(ek);
  for (const ek of Object.keys(s.board.edges)) adj[ek] = [...new Set(E.edgeCorners(ek).flatMap((c) => byCorner[c]))].filter((n) => n !== ek);
  GRAPHS.set(s.board, adj);
  return adj;
}

/** Digs still needed after each border to put a canal on one of hex hk's borders (0: it is one). */
export function digsTo(s, adj, hk, limit = GREEDY_TUNING.lookahead) {
  const dist = {}, queue = [];
  for (const ek of Object.keys(s.board.edges)) {
    const e = s.board.edges[ek];
    if (e.a === hk || e.b === hk) { dist[ek] = 0; queue.push(ek); }
  }
  while (queue.length) {
    const ek = queue.shift();
    for (const n of adj[ek]) if (dist[n] === undefined && dist[ek] < limit) { dist[n] = dist[ek] + 1; queue.push(n); }
  }
  return dist;
}

function pickDig(s, intent = null) {
  const link = E.linkedNetwork(s);
  const net = E.networkHexes(s, link);
  const counts = expectedCounts(s, s.current);
  const adj = borderGraph(s);
  // An intent's places: worth their bonus until a canal of mine touches them,
  // whether or not another family's water is there already.
  const want = intent?.hexBonus || null;
  const wanted = (k) => (want && want[k] && !E.ownCanalAt(s, k, s.current, link) ? want[k] : 0);
  // Targets: unreached hexes worth steering toward, a few digs out. Canals
  // join at corners, so distance is counted in digs along borders.
  const targets = Object.keys(s.board.hexes)
    .filter((k) => (!net.has(k) || wanted(k) > 0) && !E.isWater(s, k))
    .map((k) => ({ k, w: (net.has(k) ? 0 : hexWorth(s, k, counts)) + wanted(k), far: wanted(k) > 0 }))
    .filter((t) => t.w >= 3)
    .map((t) => ({ ...t, dist: digsTo(s, adj, t.k, t.far ? 12 : GREEDY_TUNING.lookahead) }));
  const pull = (ek) => {           // how strongly a canal here leads toward a target
    let best = 0;
    for (const t of targets) { const d = t.dist[ek]; if (d > 0) best = Math.max(best, t.w / (1 + d)); }
    return best;
  };
  let best = null, bestScore = 0;
  for (const ek of Object.keys(s.board.edges)) {
    if (!E.canDig(s, ek).ok) continue;
    const e = s.board.edges[ek];
    if (!E.extendsNetwork(s, ek, link)) {
      // A land animal's remote dig: worth only what it opens once linked, and
      // the linker, not the digger, claims the discoveries. Taken only for a
      // rich spot.
      const sc = 0.4 * (hexWorth(s, e.a, counts) + hexWorth(s, e.b, counts)) - 0.5 * E.digCost(s, ek) - GREEDY_TUNING.remoteDig;
      if (sc > bestScore) { bestScore = sc; best = ek; }
      continue;
    }
    const fresh = [e.a, e.b].filter((hk) => !net.has(hk));
    let sc = fresh.reduce((a, hk) => a + hexWorth(s, hk, counts), 0) + pull(ek) - 0.5 * E.digCost(s, ek);
    if (want) sc += wanted(e.a) + wanted(e.b);
    if (sc > bestScore) { bestScore = sc; best = ek; }
  }
  return best;
}

/** What a building type's own effect is worth here, in rough VP; as sim/agent.py. */
export function typeExtras(s, hk, bt, left) {
  const fade = Math.min(1, left / 12), h = s.board.hexes[hk], cfg = s.config;
  let v = 0;
  if (bt.vpPerNeighbour) {
    const near = E.NEIGHBOURS.filter(([dq, dr]) => (s.buildings[E.hexKey(h.q + dq, h.r + dr)] || []).length).length;
    const bonus = bt.vpPerNeighbour * (near + fade);
    v += bt.neighbourCap ? Math.min(bonus, bt.neighbourCap) : bonus;
  }
  if (cfg.materials && h.material && bt.extracts) v += cfg.hauling === "tolls" ? 1 + 2.5 * fade : 1 + 0.3 * bt.yield * fade;   // fees from others, cheap builds for you
  if (bt.lock) v += 0.6 * E.canalsAround(s, hk) * fade;   // the bank pays for others' hauls through it
  if (bt.digDiscount) v += 2 * bt.digDiscount * fade;
  if (bt.handSize) v += 6 * bt.handSize * fade;
  if (bt.port && cfg.materials) v += (0.5 + 0.5 * fade) * Math.min(4, Math.max(0, (E.buildPrice(s, hk, bt.id).picks[0]?.edges ?? 0) - 1));
  return v;
}

/** Pearl menu, as sim/agent.py spend_pearls: an extra action of the played card's
 * kind when affordable; one pearl cashed when holding 3 (on the pearl track each
 * pearl held makes the next dearer), or at the cap. */
function spendPearls(s) {
  const p = E.currentPlayer(s), cfg = s.config;
  if (!cfg.pearls || !p.pearls) return;
  const role = E.def(s, s.turn.played).role;
  if (["dig", "build", "buy"].includes(role) && p.pearls >= cfg.pearlActionCost && p.money >= 4) E.spendPearl(s, "action");
  if (p.pearls >= (cfg.pearlEarning === "track" ? Math.min(3, cfg.pearlCap) : cfg.pearlCap)) E.spendPearl(s, "money");
}

/**
 * What hiring a card brings at once and what it would tell, in the shells the
 * greedy bot ranks cards by. Digs count only as far as the purse left would pay.
 */
export function hireExtras(s, d, purse) {
  let v = 0;
  const off = (d.arrives || []).reduce((a, e) => a + (e.kind === "digDiscount" ? e.n : 0), 0);
  for (const e of d.arrives || []) {
    if (e.kind === "dig") v += 2 * Math.min(e.n, Math.floor(Math.max(0, purse) / Math.max(1, 2 - off)));
    else if (e.kind === "income") v += 0.25 * e.n * Math.min(10, E.roundsLeft(s));
    else if (e.kind === "gift") v += E.marketCards(s).some((u) => { const x = E.def(s, u); return x.kind === e.gift && x.cost <= e.max && !x.pearls; }) ? 3 : 0;
    else if (e.kind === "seat") v += 3;
  }
  return v + E.tellsWorth(s, s.current, d);
}

/** The lodge seat worth opening most: its income, then an outer seat, which nothing else opens cheaply. */
export function bestSeat(s) {
  const left = Math.min(10, E.roundsLeft(s));
  const worth = (id) => { const x = E.techSlot(s, id); return 0.25 * left * x.income + (x.ring === "inner" ? 0 : 0.5) + (x.tech === "survey" ? 3 : 0); };
  return E.seatChoices(s).reduce((a, id) => (a === null || worth(id) > worth(a) ? id : a), null);
}

/** The free card worth most: its price and what it brings; one that leaves the game is worth only what it brings. */
export function bestGift(s) {
  let best = null, most = -1;
  E.marketCards(s).forEach((u, i) => {
    if (!E.canTakeGift(s, i).ok) return;
    const d = E.def(s, u), v = (d.abilities?.includes("fleeting") ? 0 : d.cost) + hireExtras(s, d, E.currentPlayer(s).money);
    if (v > most) { best = i; most = v; }
  });
  return best;
}

/** How much the table is likely to want a market card: its price, more for a Guide. */
const appeal = (d) => d.cost + 2 * (d.pearls || 0) + (d.role === "special" ? 5 : 0) + d.vp;
/** Another family's mark on a market card: taking it pays them something unseen. */
export const rivalMark = (s, uid) => !!s.marks?.[uid] && s.marks[uid].p !== s.current;

/**
 * Whom to send home to pay a boost, or null: what the others want most, but not
 * the animal to be hired this turn, nor one whose mark would pay a rival.
 * `digs(copy)` says whether another dig would find a use, for a boost that digs.
 */
export function bestHome(s, digs) {
  const p = E.currentPlayer(s), cards = E.marketCards(s), can = cards.map((_, i) => i).filter((i) => E.canSendHome(s, i).ok);
  if (!can.length) return null;
  const off = s.defs[s.turn.homeFor].boost.reduce((a, e) => a + (e.kind === "buyDiscount" ? e.n : 0), 0);
  let mine = -1;
  if (off) {
    cards.forEach((u, i) => { if (E.pearlPrice(s, u) <= (p.pearls || 0) && E.buyCost(s, u) - off <= p.money && (mine < 0 || appeal(E.def(s, u)) > appeal(E.def(s, cards[mine])))) mine = i; });
    if (mine < 0) return null;
  }
  const worth = (i) => appeal(E.def(s, cards[i])) - (rivalMark(s, cards[i]) ? 6 : s.marks?.[cards[i]] ? 3 : 0);
  const best = can.filter((i) => i !== mine).reduce((a, i) => (a === null || worth(i) > worth(a) ? i : a), null);
  if (best === null || off) return best;
  const c = E.cloneState(s);
  return E.sendHome(c, best).ok && digs(c) ? best : null;
}

/** Whom to follow: each design tried in a copy, the turn played out, the best kept. */
export function bestFollow(s) {
  const me = s.current, seen = new Set();
  let best = null, most = -Infinity;
  E.marketCards(s).forEach((u, i) => {
    if (!E.canFollow(s, i).ok || seen.has(s.cards[u])) return;
    seen.add(s.cards[u]);
    const c = E.cloneState(s);
    E.follow(c, i);
    greedyActions(c, null, true);
    const v = value(c, me) - (rivalMark(s, u) ? 1 : 0);
    if (v > most) { best = i; most = v; }
  });
  return best;
}

/** Where to lay a mark, and which: the best one left on what the others want most. */
export function bestMark(s) {
  const cards = E.marketCards(s), p = E.currentPlayer(s), token = ["three", "pearl", "two", "blank"].find((x) => E.tokensOf(p).includes(x));
  const worth = (i) => appeal(E.def(s, cards[i])) - (rivalMark(s, cards[i]) ? 6 : 0);
  const slot = cards.map((_, i) => i).filter((i) => E.canMark(s, i, token).ok).reduce((a, i) => (a === null || worth(i) > worth(a) ? i : a), null);
  return slot === null ? null : [slot, token];
}

/** What a player's marks lying out are worth to them, in shells: they pay about half the time. */
const MARK_WORTH = { three: 3, two: 2, pearl: 1.5, blank: 0 };
const marksOut = (s, pi) => (s.marks ? Object.values(s.marks).reduce((a, m) => a + (m.p === pi ? 0.5 * MARK_WORTH[m.token] : 0), 0) : 0);

function greedyActions(s, intent = null, fast = false) {
  const p = E.currentPlayer(s);
  spendPearls(s);
  // An intent's wishes: a bonus for a wanted building, and shells kept back from anything else.
  // A wish may name a lodge slot (a mastery's sector): it counts only where that slot can be used.
  const slotOk = (w, bt) => w.slot === undefined || !!E.pickSlot(s, s.current, bt.id, w.slot);
  const wish = (hk, bt) => (intent?.build || []).reduce((a, w) => a + ((w.hex === undefined || w.hex === hk) && (w.type === undefined || w.type === bt.id) && slotOk(w, bt) ? w.bonus : 0), 0);
  const wishSlot = (hk, bt) => (intent?.build || []).find((w) => w.slot !== undefined && (w.hex === undefined || w.hex === hk) && w.type === bt.id && slotOk(w, bt))?.slot;
  const keep = intent?.reserve || 0;
  for (let guard = 0; guard < 12; guard++) {
    const t = s.turn.pool;
    if (t.gift > 0) { const g = bestGift(s); if (g !== null) { E.takeGift(s, g); continue; } }
    if (t.seat > 0) { const x = bestSeat(s); if (x) { E.openSeat(s, x); continue; } }
    if (t.follow > 0) { const x = bestFollow(s); if (x !== null) { E.follow(s, x); continue; } }
    if (t.dig > 0) { const ek = pickDig(s, intent); if (ek) { E.dig(s, ek); continue; } }
    if (t.home > 0) { const x = bestHome(s, (c) => !!pickDig(c, intent)); if (x !== null) { E.sendHome(s, x); continue; } }
    // Build: key tiles first, then the building worth most in rough money terms.
    if (t.build > 0) {
      let best = null, bestScore = -Infinity;
      const left = E.roundsLeft(s);
      const counts = expectedCounts(s, s.current);
      const haul = fast && s.config.materials ? E.hauls(s) : undefined;   // one set of routes for every price asked here
      for (const hk of Object.keys(s.board.hexes)) {
        const h = s.board.hexes[hk];
        for (const bt of s.buildingTypes) {
          if (!E.canBuild(s, hk, bt.id, haul).ok) continue;
          const vp = E.buildingVP(s, hk, { p: s.current, type: bt.id });
          const wished = intent ? wish(hk, bt) : 0;
          if (keep && !wished && p.money - E.buildPrice(s, hk, bt.id, s.current, haul).total < keep) continue;
          const shell = E.oldShell(s, hk);   // Hermit crabs: what comes off to make room
          const sc = wished + (shell ? 0.8 * E.OLD_SHELL - 1.2 * E.buildingVP(s, hk, shell) * Math.max(0.5, counts.dig) : 0) + (h.isKey && !(s.buildings[hk] || []).some((x) => x.p === s.current) ? Math.max(0.5, counts.special) * s.config.vpPerKey * E.villageKeys(s, hk) : 0) + 1.2 * vp * Math.max(0.5, counts.dig)
            + 0.4 * (E.techOn(s) ? E.buildIncome(s, bt.id, E.pickSlot(s, s.current, bt.id)?.id) : s.config.incomePerBuilding + bt.income) * Math.min(left, 8)
            - (E.techOn(s) && E.pickSlot(s, s.current, bt.id)?.leap ? 1.5 : 0)
            + 0.8 * bt.moneyPerCanal * E.canalsAround(s, hk) - 0.8 * E.buildPrice(s, hk, bt.id, s.current, haul).total
            + typeExtras(s, hk, bt, left) + tokenValue(s, hk, Math.min(1, left / 12)) + 1.5 * (bt.freeDig || 0);
          if (shell && sc <= 0) continue;   // not worth giving up a building for
          if (sc > bestScore) { bestScore = sc; best = intent ? [hk, bt.id, wishSlot(hk, bt)] : [hk, bt.id]; }
        }
      }
      if (best) { E.build(s, ...best); continue; }
    }
    // Buy: specials first, then the priciest affordable card.
    if (t.buy > 0) {
      let best = null, bestScore = -Infinity;
      E.marketCards(s).forEach((uid, i) => {
        if (!E.canBuy(s, i).ok) return;
        const d = E.def(s, uid);
        const liked = (intent?.buyRole ? Math.max(0, ...[d.role, ...(d.also || [])].map((r) => intent.buyRole[r] || 0)) : 0) + (intent?.buyCard?.[s.cards[uid]] || 0);
        if (keep && !liked && p.money - E.buyCost(s, uid) < keep) return;
        const thins = intent?.buyTrash && [...(d.base || []), ...(d.boost || [])].some((e) => String(e.kind).startsWith("trash")) ? intent.buyTrash : 0;
        const learned = intent?.cardWorth ? intent.cardWorth(uid) : 0;   // what a learning bot has found this animal worth
        const sc = d.cost + 2 * (d.pearls || 0) + (d.role === "special" ? 5 : 0) + d.vp + liked + thins + learned + (d.arrives || d.tells ? hireExtras(s, d, p.money - E.buyCost(s, uid)) : 0) - (rivalMark(s, uid) ? 1 : 0);
        if (sc > bestScore) { bestScore = sc; best = i; }
      });
      if (best !== null) {
        const d = E.def(s, E.marketCards(s)[best]);
        E.buy(s, best, (d.cost >= 5 || d.role === "special") && d.role !== "earn" && E.canBuy(s, best, true).ok && E.roundsLeft(s) > 2);
        continue;
      }
    }
    if (t.mark > 0) { const x = bestMark(s); if (x) { E.mark(s, ...x); continue; } }
    // Trash: starting Earn cards once the deck has another Earn card.
    // With an intent to thin the deck: any starting card, Earn last; otherwise starting Earn cards once there is another.
    const thin = !!intent?.thin;
    const trashable = (src) => {
      const list = (src === "hand" ? p.hand : p.discard).filter((u) => E.canTrash(s, u, src).ok && s.cards[u].startsWith(thin ? "start" : "start-earn"));
      return thin ? list.sort((a, b) => (s.cards[a].startsWith("start-earn") ? 1 : 0) - (s.cards[b].startsWith("start-earn") ? 1 : 0))[0] : list[0];
    };
    const tu = trashable("discard") ?? trashable("hand");
    if (tu && (thin && !s.cards[tu].startsWith("start-earn") || E.ownedCards(p).some((u) => E.def(s, u).role === "earn" && !s.cards[u].startsWith("start")))) {
      E.trash(s, tu, p.discard.includes(tu) ? "discard" : "hand");
      continue;
    }
    break;
  }
}

export function value(s, pi, intent = null) {
  if (intent?.progress) return value(s, pi) + intent.progress(s, pi);
  const p = s.players[pi];
  const left = E.roundsLeft(s);
  // Each lane's score times its expected final multiplier (expectedCounts).
  const score = E.score(s, pi), exp = expectedCounts(s, pi, score.counts);
  const sc = score.lanes.reduce((a, l) => a + (exp[l.mult] ?? l.m) * l.s, 0);
  // Cards bought are future turns: value them near their price, less near the end.
  const deck = E.ownedCards(p).reduce((a, u) => a + E.keepWorth(E.def(s, u)), 0) * (left > 8 ? 1.0 : 0.3);
  // Income only pays when an Earn card is played, so it's worth less than cash.
  const incomeWorth = s.config.incomeMode === "earn" ? 0.25 : 0.5;
  const owned = Object.values(s.dug).filter((o) => o === pi).length;
  return sc + deck + 0.5 * owned + 0.8 * p.money + incomeWorth * p.income * Math.min(left, 10) + 3 * p.handSize + 0.3 * p.keys
    + 1.2 * (p.pearls || 0) + 0.8 * marksOut(s, pi);
}

// Lane priors (bots/lane-priors.json, "browser"): the mean number of cards of
// each scoring colour (weighted, rule cardWeights) the greedy bot holds in its
// final deck. The bot expects to end with its current count plus the growth
// still to come, count + (1 - f) * prior, f the share of the game played: its
// usual final deck at the start, the real count at the end. Starting cards
// count 0, so without this every lane looks worthless early on. The table
// sets it from the shipped file and what it learns after each game (app.js).
export const LANE_ROLES = ["dig", "build", "buy", "special"];
let lanePrior = { dig: 2, build: 2, buy: 2, special: 2 };
export function setLanePrior(p) {
  for (const r of LANE_ROLES) if (Number.isFinite(p?.[r])) lanePrior[r] = p[r];
}
export const getLanePrior = () => ({ ...lanePrior });

/** Each scoring colour's expected final count for player pi. */
export function expectedCounts(s, pi, counts = E.score(s, pi).counts) {
  const done = s.round - 1, f = done / Math.max(1, done + E.roundsLeft(s));
  return Object.fromEntries(LANE_ROLES.map((r) => [r, E.smoothMultiplier(s.config, counts[r] + (1 - f) * lanePrior[r])]));
}

/**
 * The greedy turn. `intent` steers it (projects.js); `opts.fast` copies the
 * game by cloneState and shares hauling routes within a build, which plays
 * the same turn in about half the time (the default path is left as it was).
 */
export function greedyTurn(s, rnd = null, intent = null, opts = null) {
  if (s.turn?.phase === "harbour") return E.chooseHarbour(s, E.bestHarbour(s));
  if (s.turn?.phase === "startTech") return E.chooseStartTech(s, E.bestStartTech(s, E.rngFn(s)));
  if (s.turn?.phase === "commit") return E.commit(s, asCommitment(s, bestPlay(E.asIfTurn(s, s.current), intent, opts)));
  const p = E.currentPlayer(s);
  if (!p.hand.length) return E.pass(s);
  let best = bestPlay(s, intent, opts);
  // Second thoughts (rule commit): a pearl turns the dial by one, if that is worth more than the pearl.
  if (E.heldTo(s) && (p.pearls || 0) > 0) {
    for (const by of [1, -1]) {
      const c = E.cloneState(s);
      if (!E.turnDial(c, by).ok) continue;
      const b = bestPlay(c, intent, opts);
      if (b.v > best.v + 0.5) best = { ...b, by };
    }
    if (best.by) E.turnDial(s, best.by);
  }
  if (best.forage !== undefined) return E.forage(s, best.forage);
  E.playCard(s, best.uid, best.disc);
  greedyActions(s, intent, !!opts?.fast);
  return E.endTurn(s);
}

/** A play as a commitment: its card, and how many it discards (none for a card that plays two others). */
export function asCommitment(s, play) {
  if (play.forage !== undefined) return { uid: play.forage === "hand" ? E.currentPlayer(s).hand[0] : play.forage, paw: true };
  return { uid: play.uid, n: noDiscards(E.def(s, play.uid)) ? 0 : play.disc.length };
}

/** The discards a player held to a dial may choose between: exactly that many, paying the boost where they can. */
function heldChoices(s, uid, rest, n) {
  const d = E.def(s, uid);
  if (d.boostCost.kind === "pair") return boostChoices(s, uid, rest);
  const paying = boostChoices(s, uid, rest).filter((ds) => ds.length === n);
  if (paying.length) return paying;
  return [[...rest].sort((a, b) => E.def(s, a).cost - E.def(s, b).cost).slice(0, n)];
}

/**
 * The greedy choice for the player on turn: { uid, disc, v } or { forage, v },
 * within what they committed to (rule commit), if they did.
 */
export function bestPlay(s, intent = null, opts = null) {
  const p = E.currentPlayer(s), held = E.heldTo(s);
  const me = s.current, fast = !!opts?.fast;
  const base = fast ? null : JSON.stringify({ ...s, log: [], history: [] });
  const copy = () => (fast ? E.cloneState(s) : JSON.parse(base));
  let best = null, bestVal = -Infinity;
  for (const uid of p.hand) {
    if (held && (held.paw || uid !== held.uid)) continue;
    const rest = p.hand.filter((u) => u !== uid);
    for (const disc of held ? heldChoices(s, uid, rest, held.n) : boostChoices(s, uid, rest)) {
      const c = copy();
      if (!E.playCard(c, uid, disc).ok) continue;
      greedyActions(c, intent, fast);
      // Holding cards has some option value, and kept cards earn pearls: on the
      // track each one is a share of the next pearl; under the earlier rule a
      // turn without discards banks one.
      const mine = c.players[me];
      const pearl = !c.config.pearls ? 0
        : c.config.pearlEarning === "track" ? 1.2 * mine.hand.length / E.pearlNeed(c, mine)
        : !disc.length && (mine.pearls || 0) < c.config.pearlCap ? 1.2 : 0;
      const v = value(c, me, intent) - 0.4 * disc.length + pearl;
      if (v > bestVal) { bestVal = v; best = { uid, disc, v }; }
    }
  }
  // Forage (brainstorm-stage-3.md 6.3): one card face down, or the whole hand.
  // Only as a lifeline: one turn ahead, money looks better than what an action
  // builds, so greedy forages only when its best play gains nothing on standing still.
  if (bestVal > value(copy(), me, intent) + 0.5) return best;
  for (const uid of [...new Set(p.hand.map((u) => s.cards[u]))].map((id) => p.hand.find((u) => s.cards[u] === id)).concat(["hand"]).concat(held ? [held.uid] : [])) {
    if (!E.canForage(s, uid).ok) continue;
    const c = copy();
    E.forage(c, uid);
    const v = value(c, me, intent);
    if (v > bestVal) { bestVal = v; best = { forage: uid, v }; }
  }
  return best;
}

export const AGENTS = { random: randomTurn, greedy: greedyTurn };
