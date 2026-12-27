// Monte Carlo computer players with style sliders: the research bots, ported
// from sim/agent.py so the browser engine is the only rules engine
// (docs/simulation.md). Pure functions over engine state, no DOM.
//
// Each bot weighs its candidate plays (a card, and how many cards to discard
// for its boost) by playing each out a few rounds under a biased playout
// policy and scoring the result. The sliders shape the playout policy and the
// targets (where to dig, what to build, what to buy); the search decides which
// card to play. So sliders are style and the search is look-ahead.
//
//   const bot = new SearchBot("digger", preset("digger"), seed);
//   while (!s.over) bot.playTurn(s);        // or one bot per seat: playTurn(s) for the current seat
//
// Roles are lower case here ("dig"), as in the engine.

import * as E from "./engine.js";
import { makeRng, tokenValue, hireExtras, bestGift, bestSeat, bestHome, bestFollow, bestMark, rivalMark } from "./agents.js";
import { hasColour } from "./notation.js";

// Weights for banked resources when a rollout stops short of the end, in VP.
const MONEY_VP = 0.3;
const INCOME_VP = 1.0;
const PEARL_VP = 0.8;
const LEND_WORTH = { money: 0.8, dig: 2.5, build: 3, buy: 3, pearlTrack: 0.4 };   // what a discard brings with it
/**
 * The animals you own are future turns, which a few rounds of look-ahead never
 * see: without this the search bots bought half as many cards as the greedy
 * bot and lost to it. Each card bought from the market is worth DECK_VP of its
 * price while the game is young, fading over its last DECK_FADE rounds (the
 * greedy bot values cards at their price, a third of it near the end).
 */
let DECK_VP = Number(globalThis.process?.env?.DECK_VP ?? 0.6);
const DECK_FADE = 12;
export function deckWorth(st, p) {
  if (!DECK_VP) return 0;
  let cost = 0;
  for (const u of E.ownedCards(p)) cost += E.keepWorth(E.def(st, u));
  return DECK_VP * cost * Math.min(1, E.roundsLeft(st) / DECK_FADE);
}   // a banked pearl: at least its cash, more as half an action
// A dig not linked to the sea: its hexes are credited as if about to open, so
// this outweighs that double count (sim/agent.py REMOTE_DIG).
const REMOTE_DIG = -6.0;
const LOOKAHEAD = 6;    // digs of steering toward a valuable hex

export const LANES = ["dig", "build", "buy", "special"];

// What a new source of r at hk is worth to pi (prototype, docs/reactive-play.md 11):
// the loads the table will still haul, the families whose canals come near it,
// the sources already near (a worn one counts for less), a shell and a half
// for each load sold, a point of renown if the rules give one, and what its
// owner saves.
const hexDist = (b, a, c) => { const x = b.hexes[a], y = b.hexes[c], dq = x.q - y.q, dr = x.r - y.r; return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)); };
function sourceContext(st, pi, link) {
  const rivals = { wood: [], stone: [] };
  for (const hk of Object.keys(st.buildings)) {
    const r = st.board.hexes[hk].material;
    if (!rivals[r] || E.extractorOwner(st, hk) === undefined) continue;
    const used = (st.wear || {})[hk] || 0, cap = st.config.sourceLoads || 0;
    rivals[r].push([hk, cap ? Math.max(0, cap - used) / cap : 1 / (1 + E.wearAt(st, used)), E.extractorOwner(st, hk)]);
  }
  const others = st.players.map((_, q) => (q === pi ? null : [...touched(st, q, link)]));
  return { rivals, others };
}
function sourceValue(st, pi, hk, r, ctx) {
  const cfg = st.config, b = st.board, f = Math.min(1, E.roundsLeft(st) / 30);
  const demand = (r === "wood" ? 16 : 6) * f;
  let near = 0, mineNear = false;
  for (const [k, w, o] of ctx.rivals[r] || []) {
    const d = hexDist(b, hk, k);
    near += w * (d <= 2 ? 1 : d <= 4 ? 0.5 : 0.25);
    if (o === pi && d <= 4) mineNear = true;
  }
  let customers = 0;
  for (const list of ctx.others) if (list && list.some((k) => hexDist(b, hk, k) <= 3)) customers++;
  const share = customers / Math.max(1, st.players.length - 1);
  const cap = cfg.sourceLoads || 99;
  const sales = Math.min(cap * 0.75, demand * 0.75 * share / (1 + near));
  return 1 + sales * (MONEY_VP * 1.5 + (cfg.renownPerLoad || 0)) + (mineNear ? 0.3 : 1) * demand * 0.25 * MONEY_VP * 2;
}

// --------------------------------------------------------------------------- //
// Sliders, plans and presets
// --------------------------------------------------------------------------- //

/** All in 0..1; 0.5 is neutral. rollouts/horizon/width are the search budget. */
export function sliders(o = {}) {
  return { dig: 0.5, build: 0.5, buy: 0.5, income: 0.5, special: 0.5, boost: 0.5, depth: 0.5, discovery: 0.5,
    thin: 0.5, hoard: 0.5, rollouts: 10, horizon: 4, width: 6, ...o };
}
const appetite = (s, role) => ({ dig: s.dig, build: s.build, buy: s.buy, earn: s.income, special: s.special })[role];

const norm = (w) => { const t = w.reduce((a, x) => a + x, 0) || 1; return w.map((x) => x / t); };

/**
 * A plan: weights on the four lanes (dig x buildings, build x deck VP,
 * buy x Reach, special x keys), optionally a second set from `switch` (a share
 * of the game) on, plus boost and hoard. The bot derives what to collect and do.
 */
export function plan({ early, late = null, switch: sw = 0.5, boost = 0.5, hoard = 0.5 }) {
  return { kind: "plan", early, late, switch: sw, boost, hoard };
}

function planWeights(p, frac) {
  const w = norm(p.late && frac >= p.switch ? p.late : p.early);
  return Object.fromEntries(LANES.map((l, i) => [l, w[i]]));
}

function planSliders(p, frac) {
  const w = planWeights(p, frac), clamp = (x) => Math.max(0.05, Math.min(0.95, x));
  return sliders({
    dig: clamp(0.3 + 0.65 * (w.buy + 0.4 * w.dig + 0.3 * w.special)),
    build: clamp(0.3 + 0.65 * (w.dig + 0.6 * w.special + 0.3 * w.build)),
    buy: clamp(0.45 + 0.45 * Math.max(...Object.values(w))),
    special: clamp(0.3 + 0.65 * (w.special + 0.6 * w.build)),
    income: 0.5, boost: p.boost, hoard: p.hoard, depth: clamp(0.35 + 0.6 * w.buy), discovery: 0.5, thin: 0.6,
  });
}

/** What owning one more card of each colour is worth to a plan, 0..1. */
function planOwn(p, frac) {
  const w = planWeights(p, frac);
  return { dig: w.dig, build: w.build, buy: w.buy, special: Math.min(1, w.special + 0.5 * w.build), earn: 0.15 };
}

export const PRESETS = {
  balanced: sliders(),
  digger: sliders({ dig: 0.95, build: 0.6, buy: 0.4, income: 0.45, depth: 0.85, discovery: 0.8, boost: 0.6 }),
  builder: sliders({ dig: 0.4, build: 0.95, buy: 0.4, income: 0.7, depth: 0.25, special: 0.6, hoard: 0.6 }),
  merchant: sliders({ dig: 0.35, build: 0.4, buy: 0.95, income: 0.6, special: 0.9, thin: 0.7, boost: 0.45 }),
  rusher: sliders({ dig: 0.7, build: 0.6, buy: 0.5, income: 0.3, boost: 0.95, hoard: 0.15, depth: 0.6 }),
  miser: sliders({ dig: 0.45, build: 0.6, buy: 0.3, income: 0.95, hoard: 0.9, boost: 0.3, thin: 0.8 }),
  prospector: sliders({ dig: 0.8, build: 0.35, buy: 0.45, income: 0.5, depth: 0.95, discovery: 0.95, boost: 0.7 }),
};

export const PLANS = {
  "lane-buildings": plan({ early: [1, 0, 0, 0] }),
  "lane-deck": plan({ early: [0, 1, 0, 0] }),
  "lane-reach": plan({ early: [0, 0, 1, 0] }),
  "lane-keys": plan({ early: [0, 0, 0, 1] }),
  "lane-even": plan({ early: [1, 1, 1, 1] }),
  // Leaning plans (balance-aims.md 5.2): two parts one lane, one part each of the others.
  "lean-buildings": plan({ early: [2, 1, 1, 1] }),
  "lean-deck": plan({ early: [1, 2, 1, 1] }),
  "lean-reach": plan({ early: [1, 1, 2, 1] }),
  "lean-keys": plan({ early: [1, 1, 1, 2] }),
};

let ELITE = {};
/** Plans saved by tournaments (sim/presets/elite.json), as its `plans` object. */
export function setElite(plans) {
  ELITE = Object.fromEntries(Object.entries(plans || {}).map(([k, d]) =>
    [k, plan({ early: d.early, late: d.late || null, switch: d.switch ?? 0.5, boost: d.boost ?? 0.5, hoard: d.hoard ?? 0.5 })]));
}

export function preset(name) {
  if (PRESETS[name]) return { ...PRESETS[name] };
  if (PLANS[name]) return PLANS[name];
  if (ELITE[name]) return ELITE[name];
  throw new Error(`unknown preset ${name}; known: ${[...Object.keys(PRESETS), ...Object.keys(PLANS), ...Object.keys(ELITE)].join(", ")}`);
}
export const presetNames = () => [...Object.keys(PRESETS), ...Object.keys(PLANS), ...Object.keys(ELITE)];

// --------------------------------------------------------------------------- //
// Lane priors (bots/lane-priors.json, "search"; sim/agent.py read "python"):
// a bot's mean final count per scoring colour. It expects to end with its
// current count plus the growth still to come: count + (1 - f) * prior.
// --------------------------------------------------------------------------- //

const DEFAULT_PRIOR = { dig: 2, build: 2, buy: 2, special: 2 };
let PRIORS = {};
/** name -> { dig, build, buy, special } (keys in any case); "*" is every bot. */
export function setSearchPriors(table) {
  PRIORS = {};
  for (const [name, row] of Object.entries(table || {})) {
    if (!row || typeof row !== "object") continue;
    PRIORS[name] = {};
    for (const [k, v] of Object.entries(row)) if (LANES.includes(k.toLowerCase()) && Number.isFinite(v)) PRIORS[name][k.toLowerCase()] = v;
  }
}
export const priorFor = (name) => ({ ...DEFAULT_PRIOR, ...(PRIORS["*"] || {}), ...(PRIORS[name] || {}) });

// --------------------------------------------------------------------------- //
// Board geometry, worked out once per board
// --------------------------------------------------------------------------- //

const GEO = new WeakMap();
function geometry(board) {
  let g = GEO.get(board);
  if (g) return g;
  const edges = Object.keys(board.edges);
  const byCorner = {};
  for (const ek of edges) for (const c of E.edgeCorners(ek)) (byCorner[c] ||= []).push(ek);
  const adj = Object.fromEntries(edges.map((ek) => [ek, [...new Set(E.edgeCorners(ek).flatMap((c) => byCorner[c]))].filter((n) => n !== ek)]));
  const incident = {};
  for (const ek of edges) { const e = board.edges[ek]; (incident[e.a] ||= []).push(ek); (incident[e.b] ||= []).push(ek); }
  const water = (hk) => board.terrain[board.hexes[hk].terrain].water;
  // For each edge: [hex, digs still needed after it to reach one of the hex's borders], within LOOKAHEAD.
  const near = Object.fromEntries(edges.map((ek) => [ek, []]));
  for (const hk of Object.keys(board.hexes)) {
    if (water(hk) || !incident[hk]) continue;
    const dist = new Map(incident[hk].map((ek) => [ek, 0]));
    let frontier = [...dist.keys()];
    while (frontier.length) {
      const next = [];
      for (const ek of frontier) {
        if (dist.get(ek) >= LOOKAHEAD) continue;
        for (const n of adj[ek]) if (!dist.has(n)) { dist.set(n, dist.get(ek) + 1); next.push(n); }
      }
      frontier = next;
    }
    for (const [ek, d] of dist) if (d > 0) near[ek].push([hk, d]);
  }
  // Depth: hex steps from a harbour over land; a harbour is 1 (sim/content.py).
  const depth = {};
  const harbours = Object.values(board.hexes).filter((h) => h.harbour && !water(h.key));
  const queue = (harbours.length ? harbours : Object.values(board.hexes).filter((h) => h.shore)).map((h) => h.key);
  queue.forEach((hk) => (depth[hk] = 1));
  for (let i = 0; i < queue.length; i++) {
    const h = board.hexes[queue[i]];
    for (const [dq, dr] of E.NEIGHBOURS) {
      const k = E.hexKey(h.q + dq, h.r + dr);
      if (board.hexes[k] && !water(k) && depth[k] === undefined) { depth[k] = depth[queue[i]] + 1; queue.push(k); }
    }
  }
  g = { edges, near, depth, water };
  GEO.set(board, g);
  return g;
}

// --------------------------------------------------------------------------- //
// The bot
// --------------------------------------------------------------------------- //

const share = (s) => { const done = s.round - 1; return done / Math.max(1, done + E.roundsLeft(s)); };

/** Hexes beside this player's linked canals. */
function touched(s, pi, link) {
  const out = new Set();
  for (const [ek, o] of Object.entries(s.dug)) {
    if (o !== pi || !link.edges.has(ek)) continue;
    const e = s.board.edges[ek];
    out.add(e.a); out.add(e.b);
  }
  return out;
}

/** Discard counts (or a colour) that could pay this card's boost; 0 is no boost. */
function boostOptions(s, uid, rest) {
  const d = E.def(s, uid), bc = d.boostCost;
  if (bc.kind === "pair") return rest.some((u) => E.def(s, u).boostCost.kind !== "pair") ? ["pair"] : [0];
  if (bc.kind === "none" || !d.boost.length) return [0];
  if (bc.kind === "threshold") return rest.length >= bc.n ? [0, bc.n] : [0];
  if (bc.kind === "scalar") return [0, ...rest.map((_, i) => i + 1)];
  if (bc.kind === "colour") return rest.some((u) => hasColour(E.def(s, u), bc.role)) ? [0, bc.role] : [0];
  if (bc.kind === "friend") return rest.some((u) => E.def(s, u).kind === bc.of) ? [0, bc.of] : [0];
  return [0];
}

export function legalMoves(s) {
  const hand = E.currentPlayer(s).hand;
  const moves = hand.flatMap((uid) => boostOptions(s, uid, hand.filter((u) => u !== uid)).map((opt) => ({ uid, opt })));
  // Forage (brainstorm-stage-3.md 6.3): one card of each design face down, or the whole hand.
  const seen = new Set();
  for (const uid of hand) {
    const id = s.cards[uid];
    if (seen.has(id) || !E.canForage(s, uid).ok) continue;
    seen.add(id);
    moves.push({ uid, opt: "forage" });
  }
  if (hand.length > 1 && E.canForage(s, "hand").ok) moves.push({ uid: "hand", opt: "forage" });
  // Board boosts (technologies): instead of the card's own boost, when the hand can pay.
  for (const uid of hand) {
    const d = E.def(s, uid), others = hand.filter((u) => u !== uid);
    for (const b of E.boardBoosts(s, s.current, d)) {
      const x = E.BOARD_BOOSTS[b];
      if (others.some((u) => !x.need || hasColour(E.def(s, u), x.need))) moves.push({ uid, opt: `board:${b}` });
    }
  }
  return moves;
}

/**
 * A token's worth on the technology board: its slot's printed income, less a
 * leap's pearl, plus a little for the slots it opens (new types to build).
 */
const TECH_WORTH = { sluice: 1.5, dredging: 2, scaffolding: 3, barge: 2, reserve: 0.5, diving: 1.5,
  relay: 3, tunnelling: 1.5, yard: 3, storey: 2, tollhouse: 2, stoneboats: 1, barter: 1.5, guild: 2, larder: 1.5, survey: 5, lustre: 1.5, secondwind: 1.5 };

export function techValue(st, pi, typeId, left) {
  const slot = E.pickSlot(st, pi, typeId);
  if (!slot) return 0;
  const x = E.techSlot(st, slot.id);
  let v = INCOME_VP * E.buildIncome(st, typeId, slot.id) - INCOME_VP * E.btype(st, typeId).income;
  if (slot.leap) v -= PEARL_VP * st.config.techLeapCost;
  // The technology itself, in rough money over the game left (Granary is in the income above).
  if (E.techLevel(st) >= (x.ring === "inner" ? 1 : 2)) v += (TECH_WORTH[x.tech] || 0) * left;
  const taken = st.players[pi].taken;
  // A capstone: this token empties a sector nobody has finished.
  if (E.techLevel(st) >= 3 && st.capstones?.[x.sector] === undefined
    && st.tech.slots.filter((y) => y.sector === x.sector && y.id !== slot.id).every((y) => taken.includes(y.id))) v += 6 + 6 * left;
  const opens = st.tech.adj[slot.id].filter((n) => n !== "centre" && !taken.includes(n) && !E.slotReachable(st, pi, n));
  return v + 0.4 * opens.length * left;
}

export class SearchBot {
  /** name picks the lane prior; style is sliders(...) or plan(...); search = [rollouts, width] overrides the budget. */
  constructor(name, style, seed = 1, search = null) {
    this.name = name;
    this.plan = style.kind === "plan" ? style : null;
    this.search = search;
    this.s = this.plan ? planSliders(this.plan, 0) : sliders(style);
    this.owns = this.plan ? planOwn(this.plan, 0) : null;
    this.rng = makeRng(seed);
    this.lanePrior = priorFor(name);
    this.fieldPrior = priorFor("*");
    this.seat = null;
    this.budget();
  }

  budget() { if (this.search) this.s = { ...this.s, rollouts: this.search[0], width: this.search[1] }; }

  phase(st) {
    if (!this.plan) return;
    const f = share(st);
    this.s = planSliders(this.plan, f);
    this.owns = planOwn(this.plan, f);
    this.budget();
  }

  // ---- card values ------------------------------------------------------ //

  cardValue(st, uid, weight = E.cardWeights(st)) {
    const d = E.def(st, uid);
    const want = Math.max(...[d.role, ...(d.also || [])].map((r) => (this.owns ? this.owns[r] : appetite(this.s, r)) || 0));
    let v = d.vp * 0.6 + want * (1 + weight(d));
    if (d.role === "earn" && !d.also) v -= 0.8 * this.s.thin;   // yellow scores nothing: tempo only
    return v;
  }

  pickDiscards(st, played, opt) {
    const weight = E.cardWeights(st);
    // Two cards at once: the two most promising plays in the rest of the hand, an Earn card first.
    if (opt === "pair") {
      return E.currentPlayer(st).hand.filter((u) => u !== played && E.def(st, u).boostCost.kind !== "pair")
        .map((u) => [u, this.prior(st, { uid: u, opt: 0 })]).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([u]) => u);
    }
    const pool = E.currentPlayer(st).hand.filter((u) => u !== played && (typeof opt !== "string" || hasColour(E.def(st, u), opt) || E.def(st, u).kind === opt));
    // Least wanted first; one that lends, or that the boost counts, sooner.
    const boost = E.def(st, played).boost, cost = (u) => {
      const x = E.def(st, u);
      let v = this.cardValue(st, u, weight);
      for (const e of x.lends || []) v -= 2 * (LEND_WORTH[e.kind] ?? 1) * e.n;
      for (const e of boost) if (e.of && e.of === x.kind) v -= 4 / e.per;
      return v;
    };
    pool.sort((a, b) => cost(a) - cost(b));
    return pool.slice(0, typeof opt === "string" ? 1 : opt);
  }

  expectedCounts(st, pi, counts = E.score(st, pi).counts) {
    // The expected multiplier: the count expected at the end, through the steps (smoothed).
    const f = share(st), prior = pi === this.seat ? this.lanePrior : this.fieldPrior;
    return Object.fromEntries(LANES.map((r) => [r, E.smoothMultiplier(st.config, counts[r] + (1 - f) * prior[r])]));
  }

  // ---- targets ---------------------------------------------------------- //

  /** The border to dig; with k, the k best, best first (for the target search). */
  pickDig(st, k = 0) {
    const ranked = [];
    const b = st.board, cfg = st.config, pi = st.current, sl = this.s, geo = geometry(b);
    const counts = this.expectedCounts(st, pi);
    const link = E.linkedNetwork(st), net = E.networkHexes(st, link), mine = touched(st, pi, link);
    // Reach is scored by band (hexReach); value a hex at its own band's points.
    const reachMul = Math.max(0.5, counts.buy) * (0.5 + sl.depth);
    const reachHex = (hk) => reachMul * E.hexReach(st, hk);
    const mp = cfg.inlandMilestone === "canals" && !st.inlandOpen && cfg.milestoneReward ? E.milestoneProgress(st, link) : null;
    const racing = mp && mp.have === mp.need - 1;
    const open = (hk) => b.hexes[hk].bonus && st.claimed[hk] === undefined;
    const worth = {};
    let any = false;
    const srcPull = {};   // free source sites I do not touch yet, while I have the building to put there
    if (cfg.hauling === "tolls" && (cfg.sourceLoads || cfg.wearStep || cfg.renownPerLoad) && !this.oldSources) {
      const typeOf = { wood: "camp", stone: "quarry" }, memo = {};
      for (const [hk, h] of Object.entries(b.hexes)) {
        if (!h.material || !typeOf[h.material] || mine.has(hk) || (st.buildings[hk] || []).length >= h.slots) continue;
        const left = (memo[h.material] ??= (E.techOn(st) ? E.buildSlots(st, pi, typeOf[h.material]).length : 1));
        if (!left) continue;
        srcPull[hk] = 0.5 * sourceValue(st, pi, hk, h.material, (memo.ctx ??= sourceContext(st, pi, link)));
      }
    }
    for (const [hk, h] of Object.entries(b.hexes)) {
      if (srcPull[hk] && net.has(hk)) { worth[hk] = srcPull[hk]; any = true; }
      if (geo.water(hk) || net.has(hk)) continue;
      let w = srcPull[hk] || 0;
      if (!h.shore) w += reachHex(hk);
      if (open(hk)) w += 4 * sl.discovery;
      if (h.slots > 0) {
        w += 0.4 * (Math.max(0.5, counts.dig) * cfg.vpPerBuilding + cfg.incomePerBuilding) * (0.5 + sl.build);
        if (h.isKey) w += Math.max(0.5, counts.special) * cfg.vpPerKey * 0.6 * E.villageKeys(st, hk);
      }
      if (w >= 3) { worth[hk] = w; any = true; }
    }
    let best = null, bestV = -1e9;
    for (const ek of geo.edges) {
      if (!E.canDig(st, ek).ok) continue;   // includes the money
      const e = b.edges[ek], cost = E.digCost(st, ek), live = E.extendsNetwork(st, ek, link);
      let v = live ? 0 : REMOTE_DIG;
      if (racing && live && (E.isInland(st, e.a) || E.isInland(st, e.b))) v += 2 * sl.discovery + 1;
      for (const hk of [e.a, e.b]) {
        if (geo.water(hk)) continue;
        const h = b.hexes[hk];
        if (live && !h.shore && !mine.has(hk)) v += reachHex(hk);
        if (live && srcPull[hk]) v += srcPull[hk];
        if (net.has(hk)) continue;
        v += 1;
        if (!h.shore) {
          v += ((geo.depth[hk] ?? 2) - 2) * (sl.depth - 0.5) * 1.2;
          if (open(hk)) v += 4 * sl.discovery;
        }
        if (h.isKey && h.slots > 0) v += 1.5 * sl.build;
      }
      if (live && any) {
        let pull = 0;
        for (const [hk, d] of geo.near[ek]) if (worth[hk] !== undefined) pull = Math.max(pull, worth[hk] / (1 + d));
        v += pull;
      }
      v -= cost * (0.4 + sl.hoard);
      v += this.rng() * 0.4;
      if (k) ranked.push([ek, v]);
      if (v > bestV) { best = ek; bestV = v; }
    }
    if (k) return ranked.filter(([, v]) => v > -4).sort((a, c) => c[1] - a[1]).slice(0, k).map(([x]) => x);
    return bestV > -4 ? best : null;
  }

  /** [hex, type] to build; with k, the k best pairs, best first. */
  pickBuild(st, k = 0) {
    const ranked = [];
    const b = st.board, cfg = st.config, pi = st.current, sl = this.s, p = E.currentPlayer(st);
    const left = Math.max(0, Math.min(1, E.roundsLeft(st) / 12));
    const haul = cfg.materials ? E.hauls(st) : undefined;
    const geo = geometry(b);
    let best = null, bestV = -1e9;
    const srcMemo = {};
    for (const [hk, h] of Object.entries(b.hexes)) {
      if (h.slots <= 0 || geo.water(hk)) continue;
      if ((st.buildings[hk] || []).length >= h.slots && !E.hasTech(st, pi, "storey") && !E.oldShell(st, hk)) continue;
      const shell = E.oldShell(st, hk);   // Hermit crabs: what comes off to make room
      let baseV = 2 + (E.techOn(st) ? 0 : INCOME_VP * cfg.incomePerBuilding);
      if (h.isKey && !(st.buildings[hk] || []).some((x) => x.p === pi)) baseV += 3 * (0.5 + sl.special) * E.villageKeys(st, hk);
      for (const bt of st.buildingTypes) {
        if (!E.canBuild(st, hk, bt.id, haul).ok) continue;   // includes the money
        const cost = E.buildPrice(st, hk, bt.id, pi, haul).total;
        let v = baseV + (bt.vp === "base" ? 0 : bt.vp - cfg.vpPerBuilding) + (E.featureOf(st, hk)?.vpBonus || 0) + tokenValue(st, hk, left);
        if (bt.vpPerNeighbour) {
          const nb = E.NEIGHBOURS.filter(([dq, dr]) => (st.buildings[E.hexKey(h.q + dq, h.r + dr)] || []).length).length;
          const bonus = bt.vpPerNeighbour * (nb + left);
          v += bt.neighbourCap ? Math.min(bonus, bt.neighbourCap) : bonus;
        }
        v += INCOME_VP * bt.income * left;
        if (E.techOn(st)) v += techValue(st, pi, bt.id, left);
        v += 0.5 * bt.moneyPerCanal * E.canalsAround(st, hk);
        if (cfg.materials && h.material && bt.extracts) v += cfg.hauling !== "tolls" ? 1 + 0.3 * bt.yield * left : this.oldSources || !(cfg.wearStep || cfg.sourceLoads || cfg.renownPerLoad) ? 1 + 2.5 * left : sourceValue(st, pi, hk, h.material, (srcMemo.ctx ??= sourceContext(st, pi, E.linkedNetwork(st))));   // fees from others, cheap builds for you
        if (bt.freeDig) v += 1.8 * bt.freeDig;   // a dig for nothing, now
        if (bt.lock) v += 0.6 * E.canalsAround(st, hk) * left;   // the bank pays for others' hauls through it
        if (bt.digDiscount) v += 2 * bt.digDiscount * left * (0.5 + sl.dig);
        if (bt.handSize) v += 6 * bt.handSize * left;
        if (bt.port && cfg.materials) v += (0.5 + 0.5 * left) * Math.min(4, Math.max(0, (geo.depth[hk] ?? 2) - 2));
        if (shell) v += E.OLD_SHELL * (0.4 + sl.hoard) - E.buildingVP(st, hk, shell);
        v -= cost * (0.4 + sl.hoard);
        v += this.rng() * 0.4;
        if (shell && v <= 0) continue;   // not worth giving up a building for
        if (k) ranked.push([[hk, bt.id], v]);
        if (v > bestV) { best = [hk, bt.id]; bestV = v; }
      }
    }
    if (k) return ranked.sort((a, c) => c[1] - a[1]).slice(0, k).map(([x]) => x);
    return best;
  }

  /** [slot, top]: the card to buy, and whether to pay to put it on top of the draw pile. */
  pickBuy(st) {
    const p = E.currentPlayer(st), weight = E.cardWeights(st);
    let best = null, bestV = -1e9;
    E.marketCards(st).forEach((uid, slot) => {
      const d = E.def(st, uid), cost = E.buyCost(st, uid);
      if (cost > p.money || E.pearlPrice(st, uid) > (p.pearls || 0)) return;
      let v = this.cardValue(st, uid, weight) + d.vp * 0.8 - cost * (0.5 + this.s.hoard) - PEARL_VP * E.pearlPrice(st, uid);
      if (d.arrives || d.tells) v += 0.6 * hireExtras(st, d, p.money - cost) - (d.abilities?.includes("fleeting") ? this.cardValue(st, uid, weight) : 0);
      if (rivalMark(st, uid)) v -= 0.5;   // it would pay them
      v += this.rng() * 0.4;
      if (v > bestV) { best = slot; bestV = v; }
    });
    if (best === null) return null;
    // On top: a dear action card (tier 2, a Special) is worth having next turn.
    const uid = E.marketCards(st)[best], d = E.def(st, uid), tc = E.topCost(st);
    const top = tc !== null && p.money >= E.buyCost(st, uid) + tc + 1 && d.role !== "earn" && !d.abilities?.includes("fleeting")
      && (d.cost >= 5 || d.role === "special") && E.roundsLeft(st) > 2;
    return [best, top];
  }

  /** The least wanted card in the allowed piles; non-Earn cards only for a thinning bot. */
  pickTrash(st) {
    const p = E.currentPlayer(st), pool = st.turn.pool, weight = E.cardWeights(st);
    const piles = [];
    if ((pool.trashHand || 0) + (pool.trashAny || 0) > 0) piles.push("hand");
    if ((pool.trashDiscard || 0) + (pool.trashAny || 0) > 0) piles.push("discard");
    let best = null, bestV = 1e9;
    for (const src of piles) {
      for (const uid of src === "hand" ? p.hand : p.discard) {
        if (uid === st.turn.played || !E.canTrash(st, uid, src).ok) continue;
        let v = this.cardValue(st, uid, weight);
        if (E.def(st, uid).role === "earn" && !E.def(st, uid).also) v -= 2 * this.s.thin;   // the designed late-game cleanup
        if (v < bestV) { best = [uid, src]; bestV = v; }
      }
    }
    if (!best) return null;
    if (E.def(st, best[0]).role !== "earn" && this.s.thin < 0.35) return null;
    return best;
  }

  /** Pearl menu, as sim/agent.py spend_pearls. */
  spendPearls(st) {
    const p = E.currentPlayer(st), cfg = st.config, sl = this.s;
    if (!cfg.pearls || !p.pearls) return;
    const role = E.def(st, st.turn.played).role;
    if (["dig", "build", "buy"].includes(role) && p.pearls >= cfg.pearlActionCost && p.money >= 4 && appetite(sl, role) >= 0.5) E.spendPearl(st, "action");
    const cashAt = cfg.pearlEarning === "track" ? Math.min(cfg.pearlCap, 2 + Math.round(3 * sl.hoard)) : cfg.pearlCap;
    if ((p.pearls || 0) >= cashAt) E.spendPearl(st, "money");
    if (p.pearls && p.money >= 12 && sl.thin >= 0.5) {
      const earn = p.hand.find((u) => E.def(st, u).role === "earn");
      if (earn !== undefined) E.spendPearl(st, "redraw", earn);
    }
  }

  /** Play a move, then take its actions by this bot's targets: digs, builds, buys, trashes. */
  /** Discards for a board boost: the least wanted cards that pay it (Larder: every card worth little). */
  boardDiscards(st, uid, b) {
    const x = E.BOARD_BOOSTS[b], hand = E.currentPlayer(st).hand.filter((u) => u !== uid);
    const fit = hand.filter((u) => !x.need || hasColour(E.def(st, u), x.need))
      .map((u) => [u, this.cardValue(st, u)]).sort((a, c) => a[1] - c[1]);
    if (!x.n) { const low = fit.filter(([, v]) => v < 1.2).map(([u]) => u); return low.length ? low : fit.slice(0, 1).map(([u]) => u); }
    return fit.slice(0, x.n).map(([u]) => u);
  }

  resolve(st, move) {
    if (move.opt === "forage") return E.forage(st, move.uid);
    if (typeof move.opt === "string" && move.opt.startsWith("board:")) {
      const b = move.opt.slice(6);
      if (!E.playCard(st, move.uid, this.boardDiscards(st, move.uid, b), b).ok) E.playCard(st, move.uid, []);
      return this.actions(st, true);
    }
    const discards = move.opt === 0 ? [] : this.pickDiscards(st, move.uid, move.opt);
    if (!E.playCard(st, move.uid, discards).ok) { E.playCard(st, move.uid, []); }
    return this.actions(st, true);
  }

  /** Take the played card's actions; then, with Second wind and pearls to spare, a second card. */
  actions(st, first) {
    this.spendPearls(st);
    const pool = st.turn.pool;
    // A target chosen by the search (PlannerBot) goes first; the rest by the formulas.
    const forced = this.forced; this.forced = null;
    if (pool.follow > 0) { const x = bestFollow(st); if (x !== null) E.follow(st, x); }
    if (forced?.dig && pool.dig > 0) E.dig(st, forced.dig);
    if (forced?.build && pool.build > 0) E.build(st, ...forced.build);
    for (let guard = 0; guard < 30 && pool.dig > 0; guard++) { const ek = this.pickDig(st); if (!ek || !E.dig(st, ek).ok) break; }
    for (let guard = 0; guard < 30 && pool.build > 0; guard++) { const x = this.pickBuild(st); if (!x || !E.build(st, ...x).ok) break; }
    for (let guard = 0; guard < 30 && pool.dig > 0; guard++) { const ek = this.pickDig(st); if (!ek || !E.dig(st, ek).ok) break; }   // a Burrow's free dig
    // A boost paid from the fair: one goes home at a time, and what it gives is used.
    for (let guard = 0; guard < 5 && pool.home > 0; guard++) {
      const x = bestHome(st, (c) => !!this.pickDig(c));
      if (x === null || !E.sendHome(st, x).ok) break;
      for (let k = 0; k < 9 && pool.dig > 0; k++) { const ek = this.pickDig(st); if (!ek || !E.dig(st, ek).ok) break; }
    }
    const undug = pool.dig || 0;
    for (let guard = 0; guard < 30 && pool.buy > 0; guard++) { const x = this.pickBuy(st); if (x === null || !E.buy(st, ...x).ok) break; }
    // What came with an animal just hired: a companion, a seat, a day's digging.
    for (let guard = 0; guard < 5 && pool.gift > 0; guard++) { const g = bestGift(st); if (g === null || !E.takeGift(st, g).ok) break; }
    for (let guard = 0; guard < 5 && pool.seat > 0; guard++) { const x = bestSeat(st); if (!x || !E.openSeat(st, x).ok) break; }
    if (pool.dig > undug) for (let guard = 0; guard < 30 && pool.dig > 0; guard++) { const ek = this.pickDig(st); if (!ek || !E.dig(st, ek).ok) break; }
    for (let guard = 0; guard < 4 && pool.mark > 0; guard++) { const x = bestMark(st); if (!x || !E.mark(st, ...x).ok) break; }
    for (let guard = 0; guard < 10; guard++) { const x = this.pickTrash(st); if (!x || !E.trash(st, ...x).ok) break; }
    const p = E.currentPlayer(st);
    if (first && p.hand.length && (p.pearls || 0) >= 4 && E.hasTech(st, st.current, "secondwind") && E.spendPearl(st, "secondwind").ok) {
      const moves = legalMoves(st).filter((m) => m.opt !== "forage");
      const m = moves.map((x) => [x, this.prior(st, x)]).sort((a, c) => c[1] - a[1])[0]?.[0];
      const discards = !m || m.opt === 0 || typeof m.opt === "string" ? [] : this.pickDiscards(st, m.uid, m.opt);
      if (!E.playCard(st, m.uid, discards).ok) E.playCard(st, m.uid, []);
      return this.actions(st, false);
    }
    return E.endTurn(st);
  }

  // ---- move priors and rollouts ----------------------------------------- //

  prior(st, move) {
    const p = E.currentPlayer(st), cfg = st.config;
    if (move.opt === "forage") {
      // A lifeline: worth it when broke, and cheapest with a card you don't want.
      const broke = 1 - Math.min(p.money, 8) / 8;
      if (move.uid === "hand") return -2.5 + 2.2 * broke - 0.15 * p.hand.length;
      return -1.6 + 2.2 * broke - 0.25 * this.cardValue(st, move.uid);
    }
    const d = E.def(st, move.uid);
    if (move.opt === "pair") {        // two plays in one turn: the better one, and most of the other
      const vs = this.pickDiscards(st, move.uid, "pair").map((u) => this.prior(st, { uid: u, opt: 0 })).sort((a, b) => b - a);
      return vs[0] + (vs.length > 1 ? Math.max(0, 0.7 * vs[1]) : 0);
    }
    if (d.boostCost.kind === "pair") return -6;   // played alone it does nothing
    let v = appetite(this.s, d.role) * 2;
    // Playing an action you cannot pay for wastes the turn outright.
    if (d.role === "dig") {
      const link = E.linkedNetwork(st);
      let cheapest = 99;
      for (const ek of geometry(st.board).edges) {
        if (st.dug[ek] !== undefined || !E.extendsNetwork(st, ek, link)) continue;
        cheapest = Math.min(cheapest, st.board.edges[ek].cost);
      }
      if (cheapest > p.money) v -= 4;
    } else if (d.role === "build") {
      const net = E.networkHexes(st);
      let cheapest = Infinity;
      const haul = cfg.materials ? E.hauls(st) : undefined;
      for (const [hk, h] of Object.entries(st.board.hexes)) {
        if (h.slots <= 0 || (st.buildings[hk] || []).length >= h.slots || E.isWater(st, hk)) continue;
        if (cfg.buildNeedsNetwork && !net.has(hk)) continue;
        if (E.inlandClosed(st) && E.isInland(st, hk)) continue;
        cheapest = Math.min(cheapest, E.buildPrice(st, hk, st.buildingTypes[0].id, st.current, haul).total);
        if (cheapest <= p.money) break;
      }
      if (cheapest > p.money) v -= 4;
    } else if (d.role === "buy") {
      const m = E.marketCards(st);
      if (!m.length || Math.min(...m.map((u) => E.def(st, u).cost)) > p.money) v -= 4;
    } else if (d.role === "earn") {
      v += (1 - Math.min(p.money, 10) / 10) * 1.6;
    }
    if (move.opt !== 0) {
      const n = typeof move.opt === "string" ? 1 : move.opt;
      v += (this.s.boost - 0.45) * 2.4 - 0.25 * Math.max(0, n - 1);
    }
    return v;
  }

  rolloutMove(st) {
    const moves = legalMoves(st);
    const w = moves.map((m) => Math.exp(this.prior(st, m)));
    let r = this.rng() * w.reduce((a, x) => a + x, 0);
    for (let i = 0; i < moves.length; i++) { r -= w[i]; if (r <= 0) return moves[i]; }
    return moves[moves.length - 1];
  }

  evaluate(st, pi) {
    const totals = st.players.map((_, i) => {
      const sc = E.score(st, i), exp = this.expectedCounts(st, i, sc.counts);
      return sc.lanes.reduce((a, l) => a + (exp[l.mult] ?? l.m) * l.s, 0);
    });
    const best = Math.max(...totals.filter((_, i) => i !== pi), 0);
    const p = st.players[pi], cfg = st.config;
    let banked = p.money * MONEY_VP + p.income * INCOME_VP + (p.pearls || 0) * PEARL_VP;
    if (cfg.pearls && cfg.pearlEarning === "track") banked += (PEARL_VP * (p.pearlTrack || 0)) / E.pearlNeed(st, p);
    banked += deckWorth(st, p);
    return totals[pi] - best + banked;
  }

  /** Play on from st (the acting player has moved) for up to `horizon` round ends; score for pi. */
  rollout(st, pi) {
    const rounds = Math.min(this.s.horizon, Math.ceil(E.roundsLeft(st)));
    const stop = st.round + rounds;
    while (!st.over && st.round < stop) {
      if (!E.currentPlayer(st).hand.length) { E.pass(st); continue; }
      this.resolve(st, this.rolloutMove(st));
    }
    return this.evaluate(st, pi);
  }

  choose(st) {
    this.phase(st);
    this.seat = st.current;
    let moves = legalMoves(st);
    if (moves.length <= 1) return moves[0] || null;
    moves = moves.map((m) => [m, this.prior(st, m)]).sort((a, b) => b[1] - a[1]).slice(0, this.s.width).map(([m]) => m);
    let best = moves[0], bestV = -1e18;
    for (const m of moves) {
      let total = 0;
      for (let k = 0; k < this.s.rollouts; k++) {
        const g = E.cloneState(st, Math.floor(this.rng() * 4294967296));
        this.resolve(g, m);
        total += this.rollout(g, this.seat);
      }
      const avg = total / this.s.rollouts;
      if (avg > bestV) { best = m; bestV = avg; }
    }
    return best;
  }

  /** Take the current player's whole turn. */
  playTurn(st) {
    if (st.turn?.phase === "harbour") return E.chooseHarbour(st, E.bestHarbour(st, this.rng));
    if (st.turn?.phase === "startTech") return E.chooseStartTech(st, E.bestStartTech(st, this.rng, this.startPrefer || null));
    if (E.dialsOn(st)) throw new Error("the search bots have not been taught to commit (rule commit); use greedy, greedy-guess, projects or random");
    if (!E.currentPlayer(st).hand.length) return E.pass(st);
    const m = this.choose(st);
    this.seat = st.current;
    return this.resolve(st, m);
  }
}
