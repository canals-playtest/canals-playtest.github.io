// Canals rules engine. Pure state + functions, no DOM: runs in the browser and
// in Node (see web/test/smoke.mjs), so a bot or batch simulator can drive it.
//
// It implements the settled rules as sim/rules.py does — keep the two in step.
// Rule *values* are shared with sim/rules.py through rules/defaults.json, so the
// numbers cannot drift; rule *logic* still lives in both places. Candidate rules
// from docs/alternatives.md are kept as options, all off by default.
//
// The state is plain JSON (RNG included), so undo and autosave are JSON copies.

import { cardDef, resolveEffects, legalDiscards, parseEffects, displayName, hasColour, lent, noDiscards, ROLES } from "./notation.js";
import SHARED from "../../rules/defaults.json" with { type: "json" };

// Every rule value lives in rules/defaults.json, shared with sim/rules.py.
// Do not add a literal default here: add the rule to the JSON instead, then
// run `python3 tools/check_rules.py`.

/** name -> { value, status: "settled" | "assumed" | "alternative", note } */
export const RULES = SHARED.rules;

export const DEFAULTS = {
  seed: 1, // runtime, not a rule
  ...Object.fromEntries(Object.entries(SHARED.rules).map(([k, r]) => [k, r.value])),
};

export const PLAYER_COLOURS = ["#d1495b", "#2e86ab", "#edae49", "#66a182", "#8d6a9f"];

// --------------------------------------------------------------------------- //
// RNG (mulberry32, state kept in the game state so it survives JSON copies)
// --------------------------------------------------------------------------- //

/** A random function drawing on the game's own RNG, so seeded games stay repeatable. */
export const rngFn = (state) => () => rand(state);

function rand(state) {
  let t = (state.rng = (state.rng + 0x6d2b79f5) >>> 0);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function shuffle(state, arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand(state) * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// --------------------------------------------------------------------------- //
// Board
// --------------------------------------------------------------------------- //

const TRUEISH = new Set(["true", "yes", "y", "1", "t"]);
const truthy = (v) => TRUEISH.has(String(v || "").trim().toLowerCase());
export const NEIGHBOURS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
export const hexKey = (q, r) => `${q},${r}`;
export const edgeKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

// Canals run along hex borders, so they connect only where two borders share
// a corner, as roads do in Catan. A corner is named by the three hexes that
// meet there ("4,1/4,2/5,1"), whether or not they are all on the map. An edge
// is named by its two hexes, and a corner name depends only on coordinates,
// so it is cached by edge key.
const CORNERS = new Map();
const parseKey = (k) => k.split(",").map(Number);
const cornerName = (keys) => [...keys].sort().join("/");

/** The two corners of the border between adjacent hexes a and b. */
export function edgeCorners(ek) {
  let c = CORNERS.get(ek);
  if (c) return c;
  const [ka, kb] = ek.split("|");
  const [aq, ar] = parseKey(ka), [bq, br] = parseKey(kb);
  const i = NEIGHBOURS.findIndex(([dq, dr]) => aq + dq === bq && ar + dr === br);
  if (i < 0) throw new Error(`${ek} is not a border between neighbours`);
  const side = (j) => { const [dq, dr] = NEIGHBOURS[(j + 6) % 6]; return hexKey(aq + dq, ar + dr); };
  c = [cornerName([ka, kb, side(i - 1)]), cornerName([ka, kb, side(i + 1)])];
  CORNERS.set(ek, c);
  return c;
}

/** A corner where a harbour (any land, on a map without harbours) meets open water. */
function isMouth(corner, hexes, terrain, harbourMap) {
  const hs = corner.split("/").map((k) => hexes[k]);
  const wet = (h) => h && terrain[h.terrain].water && !terrain[h.terrain].band;   // the sea, not a lake
  return hs.some(wet) && hs.some((h) => h && !wet(h) && (!harbourMap || h.harbour));
}

/** Harbour mouths: where the network starts. Saved boards from before mouths were stored recompute them. */
export function harbourMouths(state) {
  const b = state.board;
  if (!b.mouths) {
    const m = new Set();
    for (const ek of Object.keys(b.edges)) for (const c of edgeCorners(ek)) if (isMouth(c, b.hexes, b.terrain, b.harbourMap)) m.add(c);
    b.mouths = [...m].sort();
  }
  return b.mouths;
}

/** The board for `players` players: hexes whose players column is above it are
 * left out, so the board grows with the player count. As sim/content.py. */
export function buildBoard(hexRows, terrainRows, players = Infinity) {
  const terrain = {}, features = {};
  for (const t of terrainRows) {
    if (!t.id) continue;
    if ((t.kind || "").trim().toLowerCase() === "feature") {
      // A feature (stage 2) sits on a band's terrain: hills, marsh.
      features[t.id] = { id: t.id, name: t.name || t.id, fill: t.fill || "", ink: t.ink || "#333",
        digMod: Number(t.dig_mod) || 0, site: truthy(t.buildable), vpBonus: Number(t.vp_bonus) || 0, reachBonus: Number(t.reach_bonus) || 0 };
      continue;
    }
    const water = truthy(t.water);
    terrain[t.id] = {
      id: t.id, name: t.name || t.id, fill: t.fill || "#ddd", ink: t.ink || "#333",
      water, buildable: truthy(t.buildable),
      digCost: Number(t.dig_cost) || 0, buildCost: Number(t.build_cost) || 0,
      // Band (stage 2): coast, inland or highland; blank for the sea. Older
      // terrain files have none: "inland" and "highland" are their own band.
      band: (t.band || "").trim().toLowerCase() || (["inland", "highland"].includes(t.id) ? t.id : water ? "" : "coast"),
      wall: truthy(t.wall),   // a crag: a border between two of these can't be dug
    };
  }
  const hexes = {};
  for (const h of hexRows) {
    const q = parseInt(h.q, 10), r = parseInt(h.r, 10);
    if (Number.isNaN(q) || Number.isNaN(r) || !terrain[h.terrain]) continue;
    if ((parseInt(h.players, 10) || 0) > players) continue;
    const t = terrain[h.terrain];
    hexes[hexKey(q, r)] = {
      key: hexKey(q, r), q, r, terrain: h.terrain, region: h.region || "",
      isKey: truthy(h.key), hub: truthy(h.hub), harbour: truthy(h.harbour), bonus: (h.bonus || "").trim(),
      material: ["clay", "wood", "stone"].includes((h.material || "").trim().toLowerCase()) ? h.material.trim().toLowerCase() : "",
      slots: h.slots !== undefined && h.slots !== "" ? parseInt(h.slots, 10) || 0 : t.buildable ? 1 : 0,
      feature: features[(h.feature || "").trim().toLowerCase()] ? (h.feature || "").trim().toLowerCase() : "",
      tokenSite: truthy(h.token) || (h.token || "").trim() === "?",
    };
    const f = features[hexes[hexKey(q, r)].feature];
    if (f && !f.site) hexes[hexKey(q, r)].slots = 0;   // marsh: no site
  }
  const water = (h) => terrain[h.terrain].water;
  const sea = (h) => water(h) && !terrain[h.terrain].band;   // open water; a lake has a band
  const around = (h) => NEIGHBOURS.map(([dq, dr]) => hexes[hexKey(h.q + dq, h.r + dr)]).filter(Boolean);
  for (const h of Object.values(hexes)) h.band = terrain[h.terrain].band;
  // Shore: land beside open water. Always reachable, so it never counts for Reach.
  for (const h of Object.values(hexes)) h.shore = !water(h) && around(h).some(sea);
  // Canals are dug on borders between two land hexes; the coastline itself is
  // not a canal. They join at corners, and the network starts at a harbour
  // mouth: a corner where a harbour meets open water. A map with no harbours
  // marked (e.g. board/alternatives/) makes every coastal corner a mouth.
  const harbourMap = Object.values(hexes).some((h) => h.harbour);
  const edges = {}, mouths = new Set();
  for (const h of Object.values(hexes)) {
    if (water(h)) continue;
    for (const n of around(h)) {
      if (water(n)) continue;
      if (terrain[h.terrain].wall && terrain[n.terrain].wall) continue;   // between two crags: no canal
      const k = edgeKey(h.key, n.key);
      if (edges[k]) continue;
      // A border costs the dearer of its two hexes: the band's cost plus its feature's (hills +1, marsh -1).
      const hexDig = (x) => Math.max(0, terrain[x.terrain].digCost + (features[x.feature]?.digMod || 0));
      edges[k] = { key: k, a: h.key, b: n.key, cost: Math.max(hexDig(h), hexDig(n)) };
      for (const c of edgeCorners(k)) if (isMouth(c, hexes, terrain, harbourMap)) mouths.add(c);
    }
  }
  return { terrain, features, hexes, edges, harbourMap, mouths: [...mouths].sort() };
}

export const isWater = (state, hk) => { const h = state.board.hexes[hk]; return !!h && state.board.terrain[h.terrain].water; };

/** "inland" if the edge touches an inland hex (it costs inland prices), else "coastal". */
export const edgeZone = (state, ek) => {
  const e = state.board.edges[ek];
  return [e.a, e.b].some((k) => isInland(state, k)) ? "inland" : "coastal";
};

/** A hex's band: "coast", "inland", "highland", or "" for the sea. */
export const bandOf = (state, hk) => state.board.hexes[hk]?.band ?? "";
const isLake = (state, hk) => { const h = state.board.hexes[hk]; return !!h && state.board.terrain[h.terrain].water && !!h.band; };

/** Reach points for an opened hex: by band (rule reachBands), else vpPerReach. */
export function hexReach(state, hk) {
  const bands = String(state.config.reachBands || "").split(",").map((x) => Number(x));
  if (bands.length < 3 || bands.some(Number.isNaN)) return state.config.vpPerReach + (featureOf(state, hk)?.reachBonus || 0);
  return bands[{ coast: 0, inland: 1, highland: 2 }[bandOf(state, hk)] ?? 0] + (featureOf(state, hk)?.reachBonus || 0);
}

/** A hex's feature (hills, marsh) or undefined. */
export const featureOf = (state, hk) => state.board.features?.[state.board.hexes[hk]?.feature];

/** Does this edge touch the highland? */
export const touchesHighland = (state, ek) => { const e = state.board.edges[ek]; return bandOf(state, e.a) === "highland" || bandOf(state, e.b) === "highland"; };

/** Does this edge start at a harbour mouth, or share a corner with a linked canal? */
export const extendsNetwork = (state, ek, link = linkedNetwork(state)) =>
  edgeCorners(ek).some((c) => link.corners.has(c));

/**
 * Own harbours: one harbour hex per player, spread along the coast (harbours
 * sorted by q, then r). On a coast with bays the harbours differ, so the
 * best of those chosen (fewest canals to the inland, then most ground within
 * four) goes to the last seat and the worst to the first, offsetting the
 * first player's head start. As Game.harbours in sim/rules.py, which (frozen at
 * stage 1, on a coast without bays) hands them out in seat order.
 */
export function assignHarbours(board, players) {
  const hb = Object.values(board.hexes).filter((h) => h.harbour).sort((a, b) => a.q - b.q || a.r - b.r).map((h) => h.key);
  if (!hb.length) return [];
  const k = hb.length;
  const chosen = Array.from({ length: players }, (_, i) => (players <= k ? hb[Math.floor(((i + 0.5) * k) / players)] : hb[i % k]));
  const rate = harbourRatings(board);
  const order = [...new Set(chosen)].sort((a, b) => rate[a].inland - rate[b].inland || rate[b].near - rate[a].near || a.localeCompare(b));
  // Distinct harbours: worst to seat 0, best to the last seat. (More players than harbours: seat order.)
  if (order.length < players) return chosen;
  return order.reverse();
}

/** For each harbour: canals from its mouths to the nearest inland border, and land hexes within four canals. */
export function harbourRatings(board) {
  const edges = Object.keys(board.edges), byCorner = {};
  for (const ek of edges) for (const c of edgeCorners(ek)) (byCorner[c] ||= []).push(ek);
  const out = {};
  for (const h of Object.values(board.hexes).filter((x) => x.harbour)) {
    const mouths = new Set(board.mouths.filter((c) => c.split("/").includes(h.key)));
    const dist = new Map(), q = [];
    for (const ek of edges) if (edgeCorners(ek).some((c) => mouths.has(c))) { dist.set(ek, 1); q.push(ek); }
    for (let i = 0; i < q.length; i++) for (const c of edgeCorners(q[i])) for (const n of byCorner[c] || []) if (!dist.has(n)) { dist.set(n, dist.get(q[i]) + 1); q.push(n); }
    let inland = 99;
    const near = new Set();
    for (const [ek, d] of dist) {
      const e = board.edges[ek];
      if ([e.a, e.b].some((x) => board.hexes[x].band === "inland" || board.hexes[x].band === "highland")) inland = Math.min(inland, d);
      if (d <= 4) { near.add(e.a); near.add(e.b); }
    }
    out[h.key] = { inland, near: near.size };
  }
  return out;
}

/** Where player pi's starting cards may dig from: their harbour's mouths and their own sea-linked canals' corners. */
export function ownCorners(state, pi, link = linkedNetwork(state)) {
  const e = netEntry(state);
  if (link === e.link) return ((e.own ||= {})[pi] ||= computeOwn(state, pi, link));
  return computeOwn(state, pi, link);
}

function computeOwn(state, pi, link) {
  const hk = state.harbours?.[pi];
  const out = new Set(harbourMouths(state).filter((c) => c.split("/").includes(hk)));
  for (const [ek, o] of Object.entries(state.dug)) if (o === pi && link.edges.has(ek)) for (const c of edgeCorners(ek)) out.add(c);
  return out;
}

export const extendsOwn = (state, ek, pi) => { const own = ownCorners(state, pi, linkedNetwork(state)); return edgeCorners(ek).some((c) => own.has(c)); };

/** Whether the card played this turn lets its diggers work away from the network here. */
export const remoteDigAllowed = (state, ek) => {
  const where = state.turn?.digAnywhere || "";
  return where === "any" || (where !== "" && where === edgeZone(state, ek));
};

/** Hubs = crossing destinations (alternative rules). `hub` column, else the land furthest from water. */
function pickHubs(board) {
  const marked = Object.values(board.hexes).filter((h) => h.hub);
  if (marked.length) return marked.map((h) => h.key);
  const dist = {};
  const queue = [];
  for (const h of Object.values(board.hexes)) if (board.terrain[h.terrain].water) { dist[h.key] = 0; queue.push(h); }
  while (queue.length) {
    const h = queue.shift();
    for (const [dq, dr] of NEIGHBOURS) {
      const n = board.hexes[hexKey(h.q + dq, h.r + dr)];
      if (n && dist[n.key] === undefined) { dist[n.key] = dist[h.key] + 1; queue.push(n); }
    }
  }
  const max = Math.max(...Object.values(dist));
  return Object.keys(dist).filter((k) => dist[k] === max && max > 0);
}

// --------------------------------------------------------------------------- //
// Building types (docs/buildings.md): nine, from board/buildings.csv, under
// the buildingTypes rule. Off, every building is the plain one.
// --------------------------------------------------------------------------- //

// With building types off, every building is this one: it needs clay, and any
// building on a clay bed, forest or mountain is its extractor. As sim/content.py PLAIN.
export const PLAIN_BUILDING = [{ id: "building", name: "Building", glyph: "■", extraCost: 0, vp: "base",
  vpPerNeighbour: 0, income: 0, moneyPerCanal: 0, minCanals: 0, supply: 0, site: "", extracts: true,
  yield: 3, needs: ["clay"], digDiscount: 0, handSize: 0, port: false, rules: "2 VP and +1 income." }];

export function buildingTypes(rows) {
  const types = (rows || []).filter((r) => r.id).map((r) => ({
    id: r.id, name: r.name || r.id, glyph: (r.glyph || r.id[0]).slice(0, 2),
    extraCost: Number(r.extra_cost) || 0,
    vp: ["base", "terrain", "", undefined, null].includes(r.vp) ? "base" : Number(r.vp) || 0,
    vpPerNeighbour: Number(r.vp_per_neighbour) || 0,
    neighbourCap: Number(r.neighbour_cap) || 0,   // most VP that bonus gives; 0 is uncapped
    income: Number(r.income) || 0, // on top of incomePerBuilding
    moneyPerCanal: Number(r.money_per_canal) || 0,
    minCanals: Number(r.min_canals) || 0,
    supply: Number(r.supply) || 0, // 0 = unlimited
    site: ["clay", "wood", "stone"].includes((r.site || "").trim().toLowerCase()) ? r.site.trim().toLowerCase() : "",
    extracts: truthy(r.extracts),   // a clay pit, logging camp or quarry: puts `yield` cubes on its hex
    yield: Number(r.yield) || 0,
    needs: (r.needs || "").split("+").map((x) => x.trim().toLowerCase()).filter((x) => ["clay", "wood", "stone"].includes(x)),
    digDiscount: Number(r.dig_discount) || 0,  // off the owner's digs that touch its hex
    freeDig: Number(r.free_dig) || 0,          // prototype: digs given at once when built, at no cost
    handSize: Number(r.hand_size) || 0,
    port: truthy(r.port),           // an inland port: import cubes can be hauled from here
    lock: truthy(r.lock),           // hauls through canals on its borders pay its owner 1 (hauling "tolls")
    rules: r.rules || "",
  }));
  return types.length ? types : PLAIN_BUILDING;
}

export const btype = (state, id) => state.buildingTypes.find((b) => b.id === id) || state.buildingTypes[0];

// --------------------------------------------------------------------------- //
// Setup
// --------------------------------------------------------------------------- //

/**
 * data: { cards, hexes, terrain, buildings? } — each a list of CSV rows.
 *   Omit `buildings` for the settled plain building.
 * config: DEFAULTS overrides plus
 *   players: ["Ana", "Ben"]
 *   startingDeck: { cardId: copiesPerPlayer }   (default: 1 of each `starting` card)
 *   market: { cardId: copies }                   (default: `copies` column of non-starting cards)
 */
export const STATE_VERSION = 10;

// --------------------------------------------------------------------------- //
// Families (docs/species-and-cards.md 6, rule families): each player is one, dealt
// at random. "traits": its trait alone; "elders": and its Elder, a card in place of a
// starting one (cards/families.csv), which is swapped for the next each time the
// tide turns. state.players[i].family; none of it is there when the rule is off.
// --------------------------------------------------------------------------- //

export const FAMILIES = {
  swans: { name: "Swans", one: "Swan", trait: "Our reach of the river", inPlaceOf: "start-build-1",
    text: "Once in each other family's turn, when it digs from one of your canals and none of its own, it pays you 1 money." },
  shrews: { name: "Water shrews", one: "Water shrew", trait: "Always hungry", inPlaceOf: "start-earn-1",
    text: "When you discard an Earn card for a boost, take 1 money." },
  terrapins: { name: "Terrapins", one: "Terrapin", trait: "In no hurry", inPlaceOf: "start-earn-1",
    text: "Each card you keep counts as two on your pearl track." },
  hermits: { name: "Hermit crabs", one: "Hermit crab", trait: "A better shell", inPlaceOf: "start-buy-1",
    text: "You may build where every place is taken if one of the buildings is yours: yours comes off first, and you take 2 money for it. You keep its craft and income, and lose its points. Not in a spring village, and not a camp or a quarry." },
};
/** What the Hermit crabs take for a building that comes off. */
export const OLD_SHELL = 2;
/** With families on, the other starting cards are the family's own young, by what they do. */
export const KIN = { "start-buy-1": "Bargainer", "start-buy-2": "Trader", "start-dig-1": "Digger", "start-dig-2": "Scout", "start-build-1": "Builder", "start-earn-1": "Gatherer" };
export const familiesOn = (state) => state.config.families === "traits" || state.config.families === "elders";
export const familyOf = (state, pi) => state.players[pi]?.family;
const isFamily = (state, pi, id) => state.players[pi]?.family === id;
const elderStage = (state) => (state.config.tides && state.config.inlandMilestone !== "none" ? state.tide || 1 : 1);

/** A family for each seat: config.familySeats, else dealt from the seed, apart from the game's own shuffles. */
function dealFamilies(cfg, n) {
  const all = Object.keys(FAMILIES);
  if (n > all.length) throw new Error(`there are only ${all.length} families so far: play without them at ${n} players`);
  if (cfg.familySeats) return cfg.familySeats;
  return shuffle({ rng: ((Number(cfg.seed) || 1) ^ 0x5f3759df) >>> 0 }, all).slice(0, n);
}

/** The tide has turned: every Elder grows. The card list is copied, as look-ahead copies of a game share it. */
function growElders(state) {
  if (state.config.families !== "elders") return;
  const cards = { ...state.cards };
  for (const [uid, id] of Object.entries(cards)) if (id.startsWith("elder-")) cards[uid] = id.replace(/\d$/, elderStage(state));
  state.cards = cards;
}

export function createGame(data, config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  const defs = {};
  for (const row of data.cards) if (row.id) defs[row.id] = cardDef(row);
  const families = ["traits", "elders"].includes(cfg.families) ? dealFamilies(cfg, cfg.players?.length || 2) : null;
  if (families) for (const [id, name] of Object.entries(KIN)) if (defs[id]) defs[id] = { ...defs[id], name, flavour: "" };
  const elders = families && cfg.families === "elders" ? data.families || [] : [];

  const state = {
    version: STATE_VERSION,   // 10: split market, tiers, market clock, game end by trigger; 9: resource cubes and pearls; 8: board grows with players; 7: inland milestone; 6: building types; 5: building materials; 4: canals join at corners and start at harbour mouths
    config: cfg,
    rng: (Number(cfg.seed) >>> 0) || 1,
    defs,
    board: buildBoard(data.hexes, data.terrain, (cfg.players && cfg.players.length) || 2),
    dug: {},          // edgeKey -> player index
    buildings: {},    // hexKey -> [{ p: player index, type: building id }]
    // docs/buildings.md: board/buildings.csv when the rule is on.
    buildingTypes: buildingTypes(cfg.buildingTypes ? data.buildings : undefined),
    // The technology board (brainstorm-stage-3.md 5): board/tech.csv, under rule techBoard.
    tech: cfg.techBoard && cfg.techBoard !== "off" && data.tech?.length && cfg.buildingTypes ? techBoard(data.tech) : null,
    claimed: {},      // hexKey -> player who took its discovery
    cubes: {},        // hexKey -> resource cubes left on an extractor (docs/resources.md)
    supply: null,     // resource -> cubes left in the import market; set below
    crossings: [],    // { hub, edges: [edgeKey], round } (alternative rules)
    players: [],
    // stack: the coastal deck; display: its cards for sale (oldest first);
    // inland / inlandDisplay: the same for inland cards (rule inlandDisplay).
    // bought: whether anyone bought from each display this round (marketClock "unbought").
    market: { display: [], stack: [], inland: [], inlandDisplay: [], gone: [], bought: { coastal: false, inland: false } },
    inlandOpen: cfg.inlandMilestone === "none",   // deep digs, inland building, inland cards
    inlandRound: cfg.inlandMilestone === "none" ? 0 : null,
    cards: {},        // uid -> cardId
    trash: [],
    round: 1,
    current: 0,
    turnNumber: 0,
    turn: null,
    endTriggered: false,
    endReason: "",    // "market", "keys", "crossing" or "cap"
    over: false,
    log: [],
    history: [],      // per-turn records for analysis
    nextUid: 1,
  };
  const mint = (id) => { const uid = state.nextUid++; state.cards[uid] = id; return uid; };

  state.hubs = pickHubs(state.board);
  state.supply = Object.fromEntries(RESOURCES.map((r) => [r, marketTrack(state).length]));
  if (!Object.values(state.board.hexes).some((h) => h.isKey) && cfg.autoKeyTiles > 0) {
    const pool = Object.values(state.board.hexes)
      .filter((h) => state.board.terrain[h.terrain].buildable && !h.shore && !state.hubs.includes(h.key))
      .map((h) => h.key).sort();
    shuffle(state, pool).slice(0, cfg.autoKeyTiles).forEach((k) => (state.board.hexes[k].isKey = true));
  }
  // Villages (key tiles) take villageSlots buildings, one a player (keys as a lane, state-of-play 3.2).
  if (cfg.villageSlots > 0) {
    for (const h of Object.values(state.board.hexes)) if (h.isKey && state.board.terrain[h.terrain].buildable) h.slots = cfg.villageSlots;
  }
  state.prizes = {};   // first-act prize id -> player index

  const startingDeck = cfg.startingDeck ||
    Object.fromEntries(Object.values(defs).filter((d) => d.deck === "starting").map((d) => [d.id, 1]));
  for (const row of elders) defs[row.id] = cardDef(row);
  const names = cfg.players && cfg.players.length ? cfg.players : ["Player 1", "Player 2"];
  state.harbours = cfg.ownHarbours ? assignHarbours(state.board, names.length) : [];   // own harbours, by seat
  dealTokens(state);
  names.forEach((name, i) => {
    const deck = [];
    const kin = families && FAMILIES[families[i]], elder = `elder-${families?.[i]}-1`;
    for (const [id, n] of Object.entries(startingDeck)) for (let k = 0; k < n; k++) if (defs[id]) deck.push(mint(k === 0 && id === kin?.inPlaceOf && defs[elder] ? elder : id));
    const p = {
      name, colour: PLAYER_COLOURS[i % PLAYER_COLOURS.length],
      draw: shuffle(state, deck), hand: [], discard: [], play: [],
      money: cfg.startingPurse, income: cfg.startingIncome, keys: 0, handSize: cfg.handSize, pearls: 0, pearlTrack: 0,
      taken: [],      // technology board slots emptied (their tokens built), in order
      stats: { turns: 0, boosted: 0, discarded: 0, digs: 0, builds: 0, buys: 0, earns: 0, trashed: 0,
        spent: 0, earned: 0, discoveries: 0, rent: 0, hauled: {}, playedByRole: {}, builtByType: {} },
    };
    if (families) p.family = families[i];
    state.players.push(p);
    drawTo(state, p, p.handSize);
  });

  // Market (docs/cards.md): a coastal and an inland deck, each tiered
  // (coastal-2 under coastal). The inland cards form their own display when
  // the inland opens (inlandDisplay), or shuffle into the coastal deck.
  const market = cfg.market || scaledMarket(defs, cfg.deckSizes, names.length);
  const piles = { coastal: [], inland: [] };
  for (const [id, n] of Object.entries(market)) {
    const d = defs[id];
    if (!d || n <= 0 || d.deck === "starting") continue;
    const pile = deckFamily(d.deck) === "inland" ? piles.inland : piles.coastal;
    for (let k = 0; k < n; k++) pile.push(mint(id));
  }
  state.market.stack = tiered(state, piles.coastal);
  state.market.inland = tiered(state, piles.inland);
  state.marketSize = state.market.stack.length + state.market.inland.length;
  if (state.inlandOpen && !cfg.inlandDisplay) {
    state.market.stack = tiered(state, [...state.market.stack, ...state.market.inland]);
    state.market.inland = [];
  }
  restock(state);

  log(state, `Game start: ${names.join(", ")}. Seed ${cfg.seed}.`);
  if (families) state.players.forEach((p) => log(state, `${p.name} leads the ${FAMILIES[p.family].name}.`));
  startTurn(state);
  // The harbour draft: the last seat chooses first, then back to the first seat.
  if (cfg.ownHarbours && cfg.harbourDraft && state.harbours.length) {
    state.harbours = names.map(() => null);
    state.draft = { order: names.map((_, i) => names.length - 1 - i) };
    state.current = state.draft.order[0];
    state.turn = { phase: "harbour", pool: {}, actions: [], discards: [] };
    log(state, `Harbour draft: ${state.players[state.current].name} chooses first.`);
  } else beginTechDraft(state);
  return state;
}

/**
 * The starting technology (balance-aims.md 3.7, rule startingTech): after
 * the harbours, in seat order (the opposite of the harbour draft), each
 * player opens one inner slot of their board. Its technology and income are
 * theirs; its token goes back in the box. No two players the same.
 */
function beginTechDraft(state) {
  if (!state.config.startingTech || !state.tech) { state.current = 0; beginRound(state); return; }
  state.draft = { order: state.players.map((_, i) => i), tech: true };
  state.current = 0;
  state.turn = { phase: "startTech", pool: {}, actions: [], discards: [] };
  log(state, `Starting technologies: ${state.players[0].name} chooses first.`);
}

/** Inner slots nobody has opened as a starting technology. */
export function startTechChoices(state) {
  if (!state.tech) return [];
  const taken = new Set(state.players.map((p) => p.startTech).filter(Boolean));
  return state.tech.slots.filter((x) => x.ring === "inner" && !taken.has(x.id)).map((x) => x.id);
}

export function chooseStartTech(state, slotId) {
  if (state.turn?.phase !== "startTech") return fail("not choosing starting technologies");
  if (!startTechChoices(state).includes(slotId)) return fail("not a free inner slot");
  const p = currentPlayer(state), x = techSlot(state, slotId);
  p.startTech = slotId;
  p.taken.push(slotId);
  const inc = x.income + (x.tech === "granary" && techLevel(state) >= 1 ? 1 : 0);
  p.income += inc;
  log(state, `${p.name} starts with ${x.name} (${x.sector}): ${x.text}${inc ? ` +${inc} income.` : ""}`);
  const next = state.draft.order[state.draft.order.indexOf(state.current) + 1];
  if (next === undefined) { state.draft = null; state.current = 0; beginRound(state); }
  else state.current = next;
  return OK;
}

/** A computer player's starting technology: one at random (so openings vary), or by a preference list. */
export function bestStartTech(state, rnd = Math.random, prefer = null) {
  const choices = startTechChoices(state);
  if (prefer) for (const tech of prefer) { const x = state.tech.slots.find((y) => y.tech === tech); if (x && choices.includes(x.id)) return x.id; }
  return choices[Math.floor(rnd() * choices.length)];
}

/** Harbours still free in the draft. */
export const draftChoices = (state) => Object.values(state.board.hexes)
  .filter((h) => h.harbour && !state.harbours.includes(h.key)).map((h) => h.key);

/** What a harbour costs in the draft: harbourPremium for a deep one (2+ canals nearer the inland than the median). */
export function harbourPremium(state, hk) {
  const r = (state.board.ratings ||= harbourRatings(state.board));
  const ds = Object.values(r).map((x) => x.inland).sort((a, b) => a - b);
  const median = ds[Math.floor(ds.length / 2)];
  return r[hk] && r[hk].inland <= median - 2 ? state.config.harbourPremium : 0;
}

/** Choose a harbour in the draft. */
export function chooseHarbour(state, hk) {
  if (state.turn?.phase !== "harbour") return fail("not choosing harbours");
  if (!draftChoices(state).includes(hk)) return fail("not a free harbour");
  const p = currentPlayer(state), cost = harbourPremium(state, hk);
  state.harbours[state.current] = hk;
  p.money -= cost;
  log(state, `${p.name} takes the harbour at ${hk}${cost ? `, paying ${cost} of their starting money: it is a deep harbour` : ""}.`);
  const next = state.draft.order[state.draft.order.indexOf(state.current) + 1];
  if (next === undefined) {
    state.draft = null;
    beginTechDraft(state);
  } else state.current = next;
  return OK;
}

/** A computer player's harbour: nearest the inland, then most ground, less its premium. */
export function bestHarbour(state, rnd = null) {
  const r = (state.board.ratings ||= harbourRatings(state.board));
  const val = (hk) => -r[hk].inland + 0.15 * r[hk].near - 0.5 * harbourPremium(state, hk) + (rnd ? rnd() * 0.5 : 0);
  return draftChoices(state).sort((a, b) => val(b) - val(a))[0];
}

function log(state, msg) { if (!state.quiet) state.log.push({ round: state.round, msg }); }

/**
 * A copy for search (computer players' look-ahead): the mutable parts copied,
 * the board, card definitions and rules shared, and no log or history. Pass
 * `rng` to give the copy its own shuffles.
 */
export function cloneState(state, rng) {
  const c = { ...state, quiet: true, log: [], history: [] };
  const deep = structuredClone({ dug: state.dug, buildings: state.buildings, claimed: state.claimed, cubes: state.cubes,
    supply: state.supply, crossings: state.crossings, tokenClaimed: state.tokenClaimed, capstones: state.capstones || {}, prizes: state.prizes || {}, players: state.players, market: state.market, trash: state.trash, turn: state.turn, wear: state.wear || {} });
  Object.assign(c, deep);
  if (state.commits) c.commits = [...state.commits];
  if (state.marks) c.marks = structuredClone(state.marks);
  if (rng !== undefined) c.rng = (rng >>> 0) || 1;
  return c;
}

export const def = (state, uid) => state.defs[state.cards[uid]];
export const currentPlayer = (state) => state.players[state.current];

function drawTo(state, p, n) {
  while (p.hand.length < n) {
    if (!p.draw.length) {
      if (!p.discard.length) break;
      p.draw = shuffle(state, p.discard);
      p.discard = [];
    }
    p.hand.push(p.draw.pop());
  }
}

/**
 * The market's copies at this player count (rule deckSizes, "deck=2p/3p/4p/5p, ...").
 * Copies are cut, never designs: Earn first, then the design with the most
 * copies (ties by file order), each design keeping at least one.
 */
export function scaledMarket(defs, deckSizes, players) {
  const all = Object.values(defs).filter((d) => d.deck !== "starting");
  const market = Object.fromEntries(all.map((d) => [d.id, d.copies]));
  for (const part of String(deckSizes || "").split(",")) {
    const [deck, sizes] = part.split("=").map((x) => (x || "").trim());
    if (!deck || !sizes) continue;
    const list = sizes.split("/").map(Number);
    const target = list[Math.min(list.length - 1, Math.max(0, players - 2))];
    const designs = all.filter((d) => d.deck === deck);
    let total = designs.reduce((a, d) => a + market[d.id], 0);
    while (total > target) {
      const cuttable = designs.filter((d) => market[d.id] > 1);
      if (!cuttable.length) break;
      const earn = cuttable.filter((d) => d.role === "earn" && !d.also);
      const from = earn.length ? earn : cuttable;
      const d = from.reduce((a, b) => (market[b.id] > market[a.id] ? b : a));
      market[d.id]--; total--;
    }
  }
  return market;
}

// --------------------------------------------------------------------------- //
// The technology board (brainstorm-stage-3.md 5): each player's honeycomb of
// building tokens. An open centre, six inner slots (one a sector) and twelve
// outer ones; a building's token comes from a slot next to an open one (the
// centre, or a slot already emptied), or from anywhere for a pearl (the leap).
// Every building comes from the board: eighteen tokens, nothing beyond.
// Geometry: inner i touches the centre, inner i±1, corner i, edges i and i-1;
// corner i touches inner i and edges i-1 and i; edge i (between sectors i and
// i+1) touches inners i and i+1 and corners i and i+1.
// --------------------------------------------------------------------------- //

export function techBoard(rows) {
  const slots = rows.filter((r) => r.id).map((r) => ({
    id: r.id, sector: r.sector, ring: r.ring, token: r.token, income: Number(r.income) || 0,
    tech: r.tech, name: r.name, text: r.text,
  }));
  const at = (ring, i) => slots.find((x) => x.ring === ring && Number(x.id.slice(1)) === ((i % 6) + 6) % 6)?.id;
  const adj = {};
  for (const x of slots) {
    const i = Number(x.id.slice(1));
    adj[x.id] = (x.ring === "inner" ? ["centre", at("inner", i + 1), at("inner", i - 1), at("corner", i), at("edge", i), at("edge", i - 1)]
      : x.ring === "corner" ? [at("inner", i), at("edge", i - 1), at("edge", i)]
      : [at("inner", i), at("inner", i + 1), at("corner", i), at("corner", i + 1)]).filter(Boolean);
  }
  return { slots, adj, sectors: [...new Set(slots.map((x) => x.sector))] };
}

export const techOn = (state) => !!state.tech;
/** The tide for rules gated by it: 3 when tides are off (everything open). */
export const tideNow = (state) => (state.config.tides && state.config.inlandMilestone !== "none" ? state.tide || 1 : 3);
/** Is this slot's ring open yet (rule techTideGate: the outer ring at the second tide)? */
export const ringOpen = (state, x) => x.ring === "inner" || !state.config.techTideGate || tideNow(state) >= 2;
const TECH_LEVEL = { income: 0, level1: 1, level2: 2, full: 3 };
/** How far the board is played: 0 tokens and income, 1 inner technologies, 2 outer ones too, 3 capstones. */
export const techLevel = (state) => (state.tech ? TECH_LEVEL[state.config.techBoard] ?? 0 : -1);

/**
 * Capstones (brainstorm-stage-3.md 5.5): the first player to empty all three
 * slots of a sector takes its tile. "One more card" tiles count two, as
 * multipliers go in steps.
 */
export const CAPSTONES = {
  Channels: { name: "Wayfinder", text: "Highland and marsh hexes count 1 more in your open water." },
  Works: { name: "Builder of halls", text: "4 more for your building score." },
  Barges: { name: "Pilot", text: "Counts as two more Buy cards." },
  Market: { name: "Elder", text: "Counts as two more Build cards." },
  Stores: { name: "Hoard-keeper", text: "If you own two or more Earn cards, counts as two more cards of the colour that scores you most (not Dig)." },
  Pearls: { name: "Pearl diver", text: "Each pearl you hold at the end counts as 1 open water, up to 4." },
};

/**
 * Capstones player pi may take now: sectors they have emptied, nobody holds,
 * from the third tide (rule techTideGate), up to capstoneLimit a player.
 */
export function claimCapstones(state, pi) {
  if (!state.tech || techLevel(state) < 3) return [];
  if (state.config.techTideGate && tideNow(state) < 3) return [];
  const p = state.players[pi], got = [];
  state.capstones ||= {};
  for (const sector of state.tech.sectors) {
    const limit = state.config.capstoneLimit || Infinity;
    if (capstonesOf(state, pi).length >= limit) break;
    if (state.capstones[sector] !== undefined) continue;
    if (!state.tech.slots.filter((x) => x.sector === sector).every((x) => p.taken.includes(x.id))) continue;
    state.capstones[sector] = pi;
    got.push(sector);
  }
  return got;
}

/** The sectors whose capstone player pi holds. */
export const capstonesOf = (state, pi) => Object.keys(state.capstones || {}).filter((k) => state.capstones[k] === pi);

/** Has player pi this technology (its slot emptied, at a level that plays it)? */
export function hasTech(state, pi, tech) {
  if (!state.tech) return false;
  const lvl = techLevel(state);
  const x = state.tech.slots.find((y) => y.tech === tech);
  if (!x || lvl < (x.ring === "inner" ? 1 : 2)) return false;
  return (state.players[pi]?.taken || []).includes(x.id);
}

/** The most pearls this player may hold: pearlCap, 2 more with Diving. */
export function pearlCapOf(state, p) {
  return state.config.pearlCap + (hasTech(state, state.players.indexOf(p), "diving") ? 2 : 0);
}
export const techSlot = (state, id) => state.tech?.slots.find((x) => x.id === id);
export const techName = (state, tech) => state.tech?.slots.find((x) => x.tech === tech)?.name || tech;

/** Can this slot be reached without a leap: next to the centre or an emptied slot? */
export function slotReachable(state, pi, id) {
  const taken = state.players[pi].taken || [];
  return state.tech.adj[id].some((n) => n === "centre" || taken.includes(n));
}

/** Slots holding a token of this type for pi: [{ id, leap }], reachable ones first, inner before outer. */
export function buildSlots(state, pi, typeId) {
  if (!state.tech) return [];
  const taken = state.players[pi].taken || [];
  const ring = { inner: 0, corner: 1, edge: 1 };
  return state.tech.slots.filter((x) => x.token === typeId && !taken.includes(x.id) && ringOpen(state, x))
    .map((x) => ({ id: x.id, leap: !slotReachable(state, pi, x.id), ring: ring[x.ring] }))
    .sort((a, b) => a.leap - b.leap || a.ring - b.ring)
    .map(({ id, leap }) => ({ id, leap }));
}

/** The slot a build would use: the one asked for if legal, else the first reachable, else a leap if affordable. */
export function pickSlot(state, pi, typeId, slotId) {
  const list = buildSlots(state, pi, typeId), p = state.players[pi];
  const leapOk = (p.pearls || 0) >= state.config.techLeapCost && state.config.techLeapCost >= 0;
  if (slotId) {
    const x = list.find((y) => y.id === slotId);
    return x && (!x.leap || leapOk) ? x : null;
  }
  return list.find((x) => !x.leap) || (leapOk ? list[0] : null) || null;
}

/** Income a building of this type gives: its slot's printed income on the board, else incomePerBuilding; plus the type's own. */
export function buildIncome(state, typeId, slotId) {
  const bt = btype(state, typeId);
  if (!state.tech) return state.config.incomePerBuilding + bt.income;
  const x = slotId ? techSlot(state, slotId) : null;
  return (x ? x.income + (x.tech === "granary" && techLevel(state) >= 1 ? 1 : 0) : 0) + bt.income;
}

/** The siteTokens rule: [{ name, code, copies, bands }]. */
export function tokenPool(cfg) {
  return String(cfg.siteTokens || "").split(";").map((x) => x.trim()).filter(Boolean).map((x) => {
    const [name, rest = ""] = x.split("=");
    const [code, copies, bands] = rest.split(":");
    return { name: name.trim(), code: (code || "").trim(), copies: Number(copies) || 1, bands: (bands || "").split("/").map((b) => b.trim()).filter(Boolean) };
  }).filter((t) => t.code);
}

/** Site tokens: each token site takes the first shuffled token allowed in its band, the most constrained sites first. */
function dealTokens(state) {
  state.tokens = {};
  state.tokenClaimed = {};
  const sites = Object.values(state.board.hexes).filter((h) => h.tokenSite);
  if (!sites.length) return;
  const bag = shuffle(state, tokenPool(state.config).flatMap((t) => Array.from({ length: t.copies }, () => t)));
  // The sites with fewest tokens allowed first (a highland site takes only a hoard), then board order.
  const fits = (h) => bag.filter((t) => !t.bands.length || t.bands.includes(h.band)).length;
  sites.sort((a, b) => fits(a) - fits(b));
  for (const h of sites) {
    const i = bag.findIndex((t) => !t.bands.length || t.bands.includes(h.band));
    if (i >= 0) { const t = bag.splice(i, 1)[0]; state.tokens[h.key] = { name: t.name, code: t.code }; }
  }
}

/** "coastal-2" -> "coastal": the market deck a card belongs to. */
export const deckFamily = (deck) => String(deck || "").toLowerCase().split("-")[0];
/** "coastal-2" -> 2; plain "coastal" is tier 1. */
export const deckTier = (deck) => { const t = String(deck || "").split("-")[1]; return /^\d+$/.test(t || "") ? Number(t) : 1; };

/** Shuffle each tier on its own and stack them, tier 1 on top (drawn first: the end). */
function tiered(state, pile) {
  const tiers = {};
  for (const uid of pile) (tiers[deckTier(def(state, uid).deck)] ||= []).push(uid);
  return Object.keys(tiers).map(Number).sort((a, b) => b - a).flatMap((t) => shuffle(state, tiers[t]));
}

function restock(state) {
  const m = state.market, size = state.config.displaySize;
  while (m.display.length < size && m.stack.length) m.display.push(m.stack.pop());
  if (state.config.inlandDisplay && state.inlandOpen) {
    while (m.inlandDisplay.length < size && m.inland.length) m.inlandDisplay.push(m.inland.pop());
  }
}

/** The cards for sale: buy slots number the coastal display, then the inland one. */
/** The cards the current player may buy: the displays, then any they reserved (Reserve). */
export const marketCards = (state) => [...state.market.display, ...state.market.inlandDisplay, ...(state.players[state.current]?.reserved || [])];

/** Both market decks are empty (the inland one too, open or not). */
export const marketExhausted = (state) => !state.market.stack.length && !state.market.inland.length;

/** Every key tile is on the sea-linked network. */
export function keysConnected(state) {
  const band = state.config.endKeysBand || "";
  const keys = Object.keys(state.board.hexes).filter((hk) => state.board.hexes[hk].isKey && (!band || bandOf(state, hk) === band));
  if (!keys.length) return false;
  const net = networkHexes(state, linkedNetwork(state));
  const need = Math.ceil(keys.length * Math.min(1, Math.max(0, Number(state.config.endKeysShare ?? 1))) - 1e-9);
  return keys.filter((hk) => net.has(hk)).length >= Math.max(1, need);
}

/**
 * An estimate of the rounds still to play, for computer players: the market
 * decks at the pace they have run down so far (a prior of one card a round
 * plus half a card a player, worth three rounds), within the cap. As
 * Game.rounds_left in sim/rules.py.
 */
export function roundsLeft(state) {
  const cfg = state.config, done = state.round - 1;
  const cap = Math.max(0, cfg.rounds - done);
  if (!cfg.endOnMarket) return cap;
  const m = state.market, left = m.stack.length + m.inland.length;
  const drawn = Math.max(0, state.marketSize - left - m.display.length - m.inlandDisplay.length);
  const prior = 1 + 0.5 * state.players.length;
  const pace = (drawn + 3 * prior) / (done + 3);
  return Math.min(cap, left / Math.max(0.5, pace) + 1);
}

function startTurn(state) {
  state.turn = { phase: "choose", played: null, discards: [], pool: {}, actions: [] };
}

// --------------------------------------------------------------------------- //
// Committing with a dial (rule commit "dial", docs/length-and-dials.md 3).
// state.commits: for each seat false (still to choose), null (nothing in hand),
// or { uid, n } or { uid, paw: true }. Unseen until all are in; then state.order
// holds the seats in the order they act, and state.orderAt where the round is.
// --------------------------------------------------------------------------- //

export const dialsOn = (state) => state.config.commit === "dial";
const playsTwo = (d) => d.boostCost.kind === "pair";

/** A new round: everyone commits, if the rule is on; else the first seat's turn. */
function beginRound(state) {
  if (!dialsOn(state)) { startTurn(state); return; }
  state.lead ??= 0;
  state.commits = state.players.map((p) => (p.hand.length ? false : null));
  state.order = null; state.orderAt = 0;
  const first = state.commits.indexOf(false);
  if (first < 0) { turnUp(state); return; }
  state.current = first;
  state.turn = { phase: "commit", played: null, discards: [], pool: {}, actions: [] };
}

/** Whether a seat may commit to this now. Any seat still to choose may, in any order. */
export function canCommit(state, c, seat = state.current) {
  const p = state.players[seat];
  if (state.over || state.turn?.phase !== "commit") return fail("not committing");
  if (!p || state.commits[seat] !== false) return fail("already committed");
  if (!p.hand.includes(c?.uid)) return fail("card not in hand");
  if (c.paw) return state.config.forageOne > 0 ? OK : fail("no foraging");
  if (!Number.isInteger(c.n) || c.n < 0 || c.n >= p.hand.length) return fail(`the dial goes from 0 to ${p.hand.length - 1}`);
  if (noDiscards(def(state, c.uid)) && c.n) return fail(`a card that ${playsTwo(def(state, c.uid)) ? "plays two others" : "works alone"} is committed with the dial at 0`);
  return OK;
}

/** Commit a seat (the first still to choose, unless named): { uid, n } or { uid, paw: true }. The last one turns them all up. */
export function commit(state, c, seat = state.current) {
  const ok = canCommit(state, c, seat);
  if (!ok.ok) return ok;
  state.commits[seat] = c.paw ? { uid: c.uid, paw: true } : { uid: c.uid, n: c.n };
  const next = state.commits.indexOf(false);
  if (next < 0) turnUp(state); else state.current = next;
  return OK;
}

/** Take a commitment back, while somebody is still choosing. */
export function withdraw(state, seat) {
  if (state.over || state.turn?.phase !== "commit") return fail("the cards are turned up");
  if (!state.commits[seat]) return fail("nothing to take back");
  state.commits[seat] = false;
  state.current = state.commits.indexOf(false);
  return OK;
}

/** All the commitments are in: turn them up, and set the order of the round. */
export function turnUp(state, commits = state.commits) {
  const n = state.players.length, from = (i) => (i - state.lead + n) % n, dial = (i) => commits[i]?.n || 0;
  state.commits = commits;
  state.order = state.players.map((_, i) => i).sort((a, b) => (state.config.commitOrder === "table" ? 0 : dial(a) - dial(b)) || from(a) - from(b));
  state.orderAt = 0;
  state.current = state.order[0];
  log(state, `Turned up: ${state.order.map((i) => `${state.players[i].name} ${!commits[i] ? "nothing" : `${displayName(def(state, commits[i].uid))} (${commits[i].paw ? "forage" : commits[i].n})`}`).join(", ")}.`);
  startTurn(state);
}

/** What the player on turn is held to, or null. A second card (Second wind) is free. */
export const heldTo = (state) => (dialsOn(state) && state.order && ["choose", "resolve"].includes(state.turn?.phase) && !state.turn.secondWind ? state.commits[state.current] || null : null);

/** Second thoughts: for 1 pearl, turn your dial by one before you play. The order stands. */
export function turnDial(state, by) {
  const c = heldTo(state), p = currentPlayer(state);
  if (state.turn?.phase !== "choose" || !c || c.paw) return fail("no dial to turn");
  if (state.turn.dialTurned) return fail("once a turn");
  if (noDiscards(def(state, c.uid))) return fail("this card has no discards");
  if (![1, -1].includes(by) || c.n + by < 0 || c.n + by >= p.hand.length) return fail("the dial does not go there");
  if ((p.pearls || 0) < 1) return fail("needs a pearl");
  p.pearls--; p.stats.pearlsSpent = (p.stats.pearlsSpent || 0) + 1; p.stats.dialsTurned = (p.stats.dialsTurned || 0) + 1;
  state.commits = state.commits.map((x, i) => (i === state.current ? { ...c, n: c.n + by } : x));
  state.turn.dialTurned = true;
  log(state, `${p.name} spends a pearl to turn the dial to ${c.n + by}.`);
  return OK;
}

/** A copy in which it is seat i's turn now with nothing committed: what a player weighs when committing. */
export function asIfTurn(state, i, rng) {
  const c = cloneState(state, rng);
  c.config = { ...c.config, commit: "off" };
  c.commits = c.order = undefined;
  c.current = i;
  startTurn(c);
  return c;
}

/** A family's trait was used once. */
function countTrait(p) { p.stats.trait = (p.stats.trait || 0) + 1; }

function gain(p, n) { p.money += n; p.stats.earned += n; }

/** Earn: collect your income (settled), or N flat money under the passive-income alternative. */
function earn(state, p, times) {
  if (!times) return;
  const n = state.config.incomeMode === "earn" ? p.income * times : times;
  gain(p, n);
  p.stats.earns += times;
  log(state, `${p.name} earns ${n}.`);
}

const NEW_POOL = () => ({ dig: 0, build: 0, buy: 0, digDiscount: 0, buildDiscount: 0, buyDiscount: 0,
  trashAny: 0, trashHand: 0, trashDiscard: 0, extraDraw: 0 });

/** Apply an effect bundle: immediate parts now, actions into this turn's pool. */
function applyEffects(state, p, fx) {
  const pool = state.turn.pool;
  for (const [k, n] of Object.entries(fx)) {
    if (k === "money") gain(p, n);
    else if (k === "income") p.income += n;
    else if (k === "keys") p.keys += n;
    else if (k === "handSize") p.handSize = Math.min(state.config.handSizeCap || Infinity, p.handSize + n);
    else if (k === "earn") earn(state, p, n);
    else if (k === "drawNow") {
      const had = p.hand.length;
      drawTo(state, p, had + n);
      log(state, `${p.name} draws ${p.hand.length - had}.`);
    }
    else pool[k] = (pool[k] || 0) + n;
  }
}

// --------------------------------------------------------------------------- //
// Turn actions. Each returns { ok: true } or { ok: false, reason }.
// --------------------------------------------------------------------------- //

const fail = (reason) => ({ ok: false, reason });
const OK = { ok: true };

/**
 * Board boosts (technologies, brainstorm-stage-3.md 5.4): printed boosts for a
 * colour, used instead of the card's own boost, never both. need: the
 * discards' colour (null: any) and how many (0: one or more).
 */
export const BOARD_BOOSTS = {
  relay: { role: "dig", need: "dig", n: 1, fx: { dig: 1 }, text: "discard a Dig card for one more dig" },
  yard: { role: "build", need: "build", n: 1, fx: { build: 1 }, text: "discard a Build card for one more build" },
  barter: { role: "buy", need: "earn", n: 1, fx: { buyDiscount: 2 }, text: "discard an Earn card for 2 off" },
  larder: { role: "earn", need: null, n: 0, fx: { money: 2 }, perCard: true, text: "2 money per card discarded" },
};

/** The board boosts player pi may use on this card. */
export function boardBoosts(state, pi, d) {
  return Object.keys(BOARD_BOOSTS).filter((k) => BOARD_BOOSTS[k].role === d.role && hasTech(state, pi, k));
}

/** Do these discards (uids) pay board boost b? */
export function boardBoostLegal(state, b, uids) { return !!BOARD_BOOSTS[b] && boardBoostOk(state, b, uids.map((u) => def(state, u))); }

function boardBoostOk(state, b, discards) {
  const x = BOARD_BOOSTS[b];
  if (x.n ? discards.length !== x.n : !discards.length) return false;
  return !x.need || discards.every((dd) => hasColour(dd, x.need));
}

/** Play a card from hand, discarding `discardUids` to boost it (or a board boost: `board`, a technology id). */
export function playCard(state, uid, discardUids = [], board = null) {
  const t = state.turn, p = currentPlayer(state);
  if (state.over || t.phase !== "choose") return fail("not choosing a card");
  if (!p.hand.includes(uid)) return fail("card not in hand");
  if (discardUids.includes(uid) || new Set(discardUids).size !== discardUids.length) return fail("bad discards");
  if (!discardUids.every((u) => p.hand.includes(u))) return fail("discard not in hand");
  const d = def(state, uid);
  // Held to a commitment: that card, and that many discards. They need not pay
  // the boost: then they are simply discarded.
  const held = heldTo(state);
  if (held) {
    if (held.paw) return fail("you set the dial to forage");
    if (uid !== held.uid) return fail("you committed to another card");
    if (d.boostCost.kind !== "pair" && discardUids.length !== held.n) return fail(`your dial says ${held.n}`);
  }
  const wasted = !!held && !board && !legalDiscards(d, discardUids.map((u) => def(state, u))) && d.boostCost.kind !== "pair";
  if (board) {
    if (!boardBoosts(state, state.current, d).includes(board)) return fail(`no ${board} board boost for this card`);
    if (!boardBoostOk(state, board, discardUids.map((u) => def(state, u)))) return fail(`${board}: ${BOARD_BOOSTS[board].text}`);
  } else if (!wasted && !legalDiscards(d, discardUids.map((u) => def(state, u)))) {
    return fail(`${d.boostCostText || "no boost"}: those discards don't pay it`);
  }

  // A card that plays two others (boost cost "P2"): they are played with it, by
  // their base lines, and what is left of the hand is discarded.
  const pair = !board && d.boostCost.kind === "pair" && discardUids.length ? discardUids : null;
  const playing = pair ? [uid, ...pair] : [uid];
  // One that works alone sends the rest of the hand away too.
  const alone = !pair && !!d.abilities?.includes("alone");
  const rest = pair || alone ? p.hand.filter((u) => !playing.includes(u)) : discardUids;

  // As sim/rules.py: the played card goes straight to the discard pile. One
  // that lives a day (ability "oneday") goes out of the game.
  p.hand = p.hand.filter((u) => !playing.includes(u) && !rest.includes(u));
  for (const u of playing) (def(state, u).abilities?.includes("oneday") ? state.trash : p.discard).push(u);
  p.discard.push(...rest);

  t.phase = "resolve";
  t.played = uid;
  // Two cards at once are one turn: what either may do holds for the whole of it.
  const acting = pair ? pair.map((u) => def(state, u)) : [d];
  const diggers = acting.filter((x) => x.base.some((e) => e.kind === "dig"));
  const where = [...new Set(acting.map((x) => x.digAnywhere).filter(Boolean))];
  t.digAnywhere = where.length > 1 ? "any" : where[0] || "";
  const abilities = [...new Set(acting.flatMap((x) => x.abilities || []))];
  if (abilities.length) t.abilities = abilities; else delete t.abilities;
  if (pair) t.together = pair; else delete t.together;
  // Own harbours: a starting card's digs extend only its player's own canals.
  // Sluice (technology): your starting cards join anyone's canals.
  // The second tide lifts it for everyone (rule tidesLiftStarters).
  const lifted = state.config.tidesLiftStarters && state.config.tides && state.tide >= 2;
  const kin = pair && diggers.length ? diggers.every((x) => x.deck === "starting") : d.deck === "starting";
  t.ownOnly = state.harbours?.length && kin && !lifted && !hasTech(state, state.current, "sluice") ? state.current : -1;
  t.starter = kin;
  t.discards = rest;
  // Second wind (technology): a second card adds to what is left of the first's pool.
  const carry = t.secondWind ? t.pool : null;
  t.secondWind = false;
  t.pool = NEW_POOL();
  if (carry) for (const [k, n] of Object.entries(carry)) t.pool[k] = (t.pool[k] || 0) + n;
  const fx = board ? { ...resolveEffects(d, 0) } : pair ? {} : resolveEffects(d, wasted ? 0 : discardUids.length, discardUids.map((u) => def(state, u)));
  if (pair) for (const x of acting) for (const [k, n] of Object.entries(resolveEffects(x, 0))) fx[k] = (fx[k] || 0) + n;
  if (board) {
    const x = BOARD_BOOSTS[board];
    for (const [k, n] of Object.entries(x.fx)) fx[k] = (fx[k] || 0) + n * (x.perCard ? discardUids.length : 1);
    t.boardBoost = board;
  } else t.boardBoost = null;
  // Cards that pay a boost, the card's or the board's, lend what they lend. Those
  // discarded for nothing (a dial that does not pay, two at once, one alone) do not.
  const lenders = pair || alone || wasted ? [] : discardUids.map((u) => def(state, u)).filter((x) => x.lends);
  for (const [k, n] of Object.entries(lent(lenders))) fx[k] = (fx[k] || 0) + n;
  if (lenders.length) p.stats.lent = (p.stats.lent || 0) + lenders.length;
  // A boost paid from the fair: animals sent home while the card is resolved (sendHome).
  if (!board && !pair && d.boostCost.kind === "fair") { t.pool.home = d.boostCost.n; t.homeFor = d.id; }
  // Always hungry (Water shrews): an Earn card discarded for a boost brings a shell.
  if (p.family === "shrews" && !pair && !alone && !wasted && rest.some((u) => hasColour(def(state, u), "earn"))) { gain(p, 1); countTrait(p); }
  t.effects = fx;
  p.stats.turns++;
  p.stats.playedByRole[d.role] = (p.stats.playedByRole[d.role] || 0) + 1;
  if (pair) { for (const x of acting) p.stats.playedByRole[x.role] = (p.stats.playedByRole[x.role] || 0) + 1; p.stats.discarded += rest.length; }
  else if (alone) p.stats.discarded += rest.length;
  else if (wasted) { p.stats.wastedDials = (p.stats.wastedDials || 0) + 1; p.stats.discarded += rest.length; }
  else if (rest.length) { p.stats.boosted++; p.stats.discarded += rest.length; }
  log(state, `${p.name} plays ${displayName(d)}${pair ? `, and with it ${acting.map(displayName).join(" and ")}` : ""}${rest.length ? ` discarding ${rest.length}` : ""}${board ? ` (board boost: ${techName(state, board)})` : ""}.${lenders.length ? ` ${lenders.map(displayName).join(" and ")} ${lenders.length === 1 ? "lends" : "lend"} a hand.` : ""}`);
  applyEffects(state, p, fx);
  return OK;
}

/**
 * The navigable canals (anyone's): every dug canal at a harbour mouth, and
 * every dug canal sharing a corner with one already linked. Returns the linked
 * edges and the corners the network reaches, mouths included.
 */
// The network depends only on which edges are dug (never undug), so it is
// cached per `dug` object and its size. Clones get their own `dug` object.
const NET_CACHE = new WeakMap();
function netEntry(state) {
  let e = NET_CACHE.get(state.dug);
  if (!e) { e = { link: null, net: null }; NET_CACHE.set(state.dug, e); }
  return e;
}

export function linkedNetwork(state) {
  const e = netEntry(state);
  return e.link ||= computeLinked(state);
}

function computeLinked(state) {
  const byCorner = {};
  for (const ek of Object.keys(state.dug)) for (const c of edgeCorners(ek)) (byCorner[c] ||= []).push(ek);
  const edges = new Set(), corners = new Set(harbourMouths(state));
  const queue = Object.keys(state.dug).filter((ek) => edgeCorners(ek).some((c) => corners.has(c)));
  queue.forEach((ek) => edges.add(ek));
  // A lake: once a linked canal reaches one of its corners, all its corners are linked.
  const lakeCorners = {};
  for (const hk of Object.keys(state.board.hexes)) if (isLake(state, hk)) lakeCorners[hk] = hexCorners(hk);
  const lakes = Object.keys(lakeCorners).length > 0;
  const reach = (c) => {
    if (corners.has(c)) return;
    corners.add(c);
    for (const n of byCorner[c] || []) if (!edges.has(n)) { edges.add(n); queue.push(n); }
    if (lakes) for (const hk of c.split("/")) if (lakeCorners[hk]) for (const lc of lakeCorners[hk]) reach(lc);
  };
  // Mouths are linked from the start; a lake touching one links too.
  for (const c of [...corners]) { corners.delete(c); reach(c); }
  while (queue.length) for (const c of edgeCorners(queue.shift())) reach(c);
  return { edges, corners };
}

/** Hexes on the navigable network: water, and every hex bordered by a linked canal. */
export function networkHexes(state, link = linkedNetwork(state)) {
  const e = netEntry(state);
  if (link === e.link) return e.net ||= computeNet(state, link);
  return computeNet(state, link);
}

function computeNet(state, link) {
  const seen = new Set(Object.keys(state.board.hexes).filter((k) => isWater(state, k)));
  for (const ek of link.edges) { const e = state.board.edges[ek]; seen.add(e.a); seen.add(e.b); }
  return seen;
}

/** Opened: an inland hex (not beside open water) on the navigable network. */
export const isOpened = (state, hk, net = networkHexes(state)) =>
  net.has(hk) && !isWater(state, hk) && !state.board.hexes[hk].shore;

// --------------------------------------------------------------------------- //
// The inland milestone (docs/map-and-network.md). Until it is reached no canal
// may have inland on both sides, nothing is built inland, and the inland cards
// stay out of the market. As sim/rules.py.
// --------------------------------------------------------------------------- //

// Beyond the coast: the inland band, and the highland past it (stage 2 map).
export const isInland = (state, hk) => { const b = state.board.hexes[hk]?.band; return b === "inland" || b === "highland"; };
/** Is the inland closed to digging and building? Only a counted milestone
 * gates them; under "open" only the cards wait, as in the earlier rule. */
export const inlandClosed = (state) => !state.inlandOpen && ["canals", "keys"].includes(state.config.inlandMilestone);

/** Inland on both sides: closed until the milestone. */
export const isDeep = (state, ek) => { const e = state.board.edges[ek]; return isInland(state, e.a) && isInland(state, e.b); };

/** { have, need, what } towards the milestone. */
export function milestoneProgress(state, link = linkedNetwork(state)) {
  const mode = state.config.inlandMilestone;
  // Per player, rounded down (at least 1), as sim/rules.py milestone_need.
  const need = mode === "open" ? 1 : Math.max(1, Math.floor(state.config.inlandMilestonePerPlayer * state.players.length + 1e-9));
  if (mode === "canals") {
    const have = [...link.edges].filter((ek) => { const e = state.board.edges[ek]; return isInland(state, e.a) || isInland(state, e.b); }).length;
    return { have, need, what: `canals bordering inland hexes` };
  }
  const net = networkHexes(state, link);
  if (mode === "keys") return { have: [...net].filter((hk) => state.board.hexes[hk].isKey).length, need, what: "key tiles on the network" };
  return { have: [...net].filter((hk) => isOpened(state, hk, net)).length, need, what: "opened inland hexes" };
}

/** Open the inland once the milestone is reached, at once, so the rest of the turn may use it. */
export function checkInland(state, quiet = false) {
  if (state.inlandOpen) return;
  const { have, need, what } = milestoneProgress(state);
  if (have < need) return;
  state.inlandOpen = true;
  state.inlandRound = state.round;
  const m = state.market;
  if (state.config.inlandDisplay) restock(state);   // the inland display opens
  else if (quiet) { m.stack.push(...m.inland); m.inland = []; }
  else { m.stack = tiered(state, [...m.stack, ...m.inland]); m.inland = []; }
  if (!quiet) {
    log(state, `Milestone: ${need} ${what}. The inland is open: canals with inland on both sides, building inland, and the inland cards.`);
    // First-mover reward: the player whose dig reached it, resolved like a discovery.
    const p = currentPlayer(state), code = state.config.milestoneReward;
    p.stats.milestone = true;
    if (code) {
      log(state, `${p.name} reached it first: ${code}.`);
      const fx = {};
      for (const x of parseEffects(code)) fx[x.kind] = (fx[x.kind] || 0) + x.n;
      applyEffects(state, p, fx);
    }
  }
}

/** Discounts apply to every action of that kind this turn (sim/rules.py). */
export function digCost(state, ek, pi = state.current) {
  const [c1, c2] = edgeCorners(ek);
  let camp = 0;   // a digging camp of yours touching the edge; camps do not stack
  if (state.buildingTypes.some((b) => b.digDiscount > 0)) for (const [hk, list] of Object.entries(state.buildings)) {
    for (const b of list) {
      const d = btype(state, b.type).digDiscount;
      if (b.p === pi && d > camp) { const hc = hexCorners(hk); if (hc.includes(c1) || hc.includes(c2)) camp = d; }
    }
  }
  let cost = state.board.edges[ek].cost;
  // Tunnelling (technology): hills cost you nothing extra.
  if (state.tech && hasTech(state, pi, "tunnelling")) {
    const e = state.board.edges[ek], b = state.board;
    const dig = (h) => Math.max(0, b.terrain[h.terrain].digCost + (h.feature === "hills" ? 0 : b.features?.[h.feature]?.digMod || 0));
    cost = Math.max(dig(b.hexes[e.a]), dig(b.hexes[e.b]));
  }
  // Sure-footed (card ability): hills and crags cost no more than the ground beside them.
  if (pi === state.current && state.turn?.abilities?.includes("surefoot")) {
    const e = state.board.edges[ek], b = state.board;
    const plain = [e.a, e.b].map((k) => b.hexes[k]).filter((h) => !b.terrain[h.terrain].wall)
      .map((h) => Math.max(0, b.terrain[h.terrain].digCost + Math.min(0, b.features?.[h.feature]?.digMod || 0)));
    if (plain.length) cost = Math.min(cost, Math.max(...plain));
  }
  const swans = swanOwed(state, ek, pi).length;
  if (pi === state.current && (state.turn?.pool?.freeDig || 0) > 0) return swans;   // a Burrow's free dig
  let c = Math.max(0, cost - (state.turn?.pool?.digDiscount || 0) - camp);
  // Dredging (technology): your first dig each turn costs 1 less, never below 1.
  if (c > 1 && state.tech && pi === state.current && !(state.turn?.actions || []).some((a) => a.type === "dig") && hasTech(state, pi, "dredging")) c -= 1;
  return c + swans;
}

/**
 * Our reach of the river (Swans): the families paid 1 by a dig here, once in each
 * other family's turn: it joins a canal of theirs and nothing of the digger's own.
 */
export function swanOwed(state, ek, pi = state.current) {
  if (!familiesOn(state)) return [];
  const cs = edgeCorners(ek), paid = pi === state.current ? state.turn?.swans || [] : [], link = linkedNetwork(state);
  const theirs = state.players.map((_, q) => q).filter((q) => q !== pi && isFamily(state, q, "swans") && !paid.includes(q)
    && cs.some((c) => ownCanalCorners(state, q, link).has(c)));
  return theirs.length && cs.some((c) => ownCorners(state, pi, link).has(c)) ? [] : theirs;
}
/** The corners on pi's linked canals, its harbour's mouths left out. */
function ownCanalCorners(state, pi, link) {
  const e = netEntry(state), hold = link === e.link ? (e.canals ||= {}) : {};
  return (hold[pi] ||= new Set(Object.entries(state.dug).filter(([ek, o]) => o === pi && link.edges.has(ek)).flatMap(([ek]) => edgeCorners(ek))));
}

export function canDig(state, ek) {
  const t = state.turn, p = currentPlayer(state);
  const e = state.board.edges[ek];
  if (!e) return fail("no such edge");
  if (t.phase !== "resolve" || (t.pool.dig || 0) < 1) return fail("no dig available");
  if (state.dug[ek] !== undefined) return fail("already dug");
  if (inlandClosed(state) && isDeep(state, ek)) return fail("inland on both sides: closed until the inland milestone");
  if (state.config.highlandNeedsBought && t.starter && touchesHighland(state, ek) && !hasTech(state, state.current, "tunnelling") && !(state.tide >= 3)) return fail("a starting card can't dig in the highland: only bought dig cards reach it");
  if (state.config.connectionRequired && t.ownOnly >= 0 && state.harbours?.length) {
    if (!extendsOwn(state, ek, t.ownOnly)) return fail("a starting card digs only from your own harbour or your own canals");
  } else if (state.config.connectionRequired && !extendsNetwork(state, ek) && !remoteDigAllowed(state, ek)) {
    const where = t.digAnywhere;
    return fail(where ? `must join the sea network: this card digs away from it only on ${where} ground`
      : "must join the sea network (only land animals dig away from it)");
  }
  if (p.money < digCost(state, ek)) return fail("not enough money");
  return OK;
}

export function dig(state, ek) {
  const ok = canDig(state, ek);
  if (!ok.ok) return ok;
  const t = state.turn, p = currentPlayer(state), e = state.board.edges[ek];
  const cost = digCost(state, ek), swans = swanOwed(state, ek);
  const before = networkHexes(state);
  if ((t.pool.freeDig || 0) > 0) { t.pool.freeDig--; p.stats.freeDigs = (p.stats.freeDigs || 0) + 1; }
  t.pool.dig--;
  p.money -= cost; p.stats.spent += cost; p.stats.digs++;
  state.dug[ek] = state.current;
  NET_CACHE.delete(state.dug);
  t.actions.push({ type: "dig", edge: ek, cost });
  log(state, `${p.name} digs the ${e.a}|${e.b} border for ${cost}${swans.length ? `, 1 of it to ${swans.map((q) => state.players[q].name).join(" and ")}: it starts from the Swans' canals` : ""}.`);
  for (const q of swans) { (t.swans ||= []).push(q); gain(state.players[q], 1); countTrait(state.players[q]); }

  // Discoveries: taken by the dig that opens the hex, including hexes that
  // light up because this dig linked a stranded chain to the sea.
  const after = networkHexes(state);
  for (const hk of after) {
    if (before.has(hk) || !isOpened(state, hk, after)) continue;
    const h = state.board.hexes[hk];
    if (!h.bonus || state.claimed[hk] !== undefined) continue;
    state.claimed[hk] = state.current;
    p.stats.discoveries++;
    log(state, `${p.name} discovers ${h.bonus} at ${hk}.`);
    const fx = {};
    for (const x of parseEffects(h.bonus)) fx[x.kind] = (fx[x.kind] || 0) + x.n;
    applyEffects(state, p, fx);
  }
  checkPrizes(state);
  checkInland(state);
  checkTides(state);
  if (state.config.networkScore === "crossings" || state.config.endOnCrossing) checkCrossings(state);
  return OK;
}

/**
 * Three tides (brainstorm-stage-3.md 10.2), rule tides. The second comes
 * with the inland milestone: the undrawn coastal tier-1 cards leave, so the
 * coastal deck is tier 2 from then. The third comes with the first highland
 * village on the network, or the coastal deck running out: the highland
 * opens to starting dig cards and the undrawn inland tier-1 cards leave.
 * The player whose turn turns a tide takes tideReward.
 */
export function checkTides(state) {
  const cfg = state.config, m = state.market;
  if (!cfg.tides || cfg.inlandMilestone === "none") return;
  state.tide ||= 1;
  const leave = (pile, family) => {
    const out = pile.filter((u) => { const d = def(state, u); return deckTier(d.deck) === 1 && deckFamily(d.deck) === family; });
    if (!out.length) return 0;
    const keep = pile.filter((u) => !out.includes(u));
    pile.length = 0; pile.push(...keep);
    m.gone.push(...out);
    return out.length;
  };
  const reward = (what) => {
    const p = currentPlayer(state), code = cfg.tideReward;
    if (!code || !state.turn || state.turn.phase === "over") return;
    log(state, `${p.name} turned the ${what} tide: ${code}.`);
    const fx = {};
    for (const x of parseEffects(code)) fx[x.kind] = (fx[x.kind] || 0) + x.n;
    applyEffects(state, p, fx);
  };
  if (state.tide === 1 && state.inlandOpen) {
    state.tide = 2;
    growElders(state);
    const n = leave(m.stack, "coastal");
    log(state, `The second tide: ${n} coastal tier-1 cards leave the game; the coastal deck is tier 2 from now.`);
  }
  if (state.tide === 2) {
    const net = networkHexes(state, linkedNetwork(state));
    const village = Object.values(state.board.hexes).some((h) => h.isKey && h.band === "highland" && net.has(h.key));
    if (village || !m.stack.length) {
      state.tide = 3;
      growElders(state);
      const n = leave(m.inland, "inland") + leave(m.stack, "inland");
      log(state, `The third tide${village ? ": a highland village is on the network" : ": the coastal deck is spent"}. The highland opens to starting dig cards; ${n} inland tier-1 cards leave the game.`);
      if (village) reward("third");
      for (let i = 0; i < state.players.length; i++) {
        const got = claimCapstones(state, (state.current + i) % state.players.length);
        if (got.length) log(state, `${state.players[(state.current + i) % state.players.length].name} takes ${got.map((k) => CAPSTONES[k]?.name).join(", ")}.`);
      }
    }
  }
}

// --------------------------------------------------------------------------- //
// Resources (docs/resources.md): Brass-style cubes on the board, never held.
// A Clay pit, Logging camp or Quarry puts cubes of its hex's resource on the
// hex when built. A building type needs certain resources; each comes from the
// cheapest connected source: an extractor (haul, plus a price to its owner
// unless it is yours) or the import market (haul from the nearest harbour or
// Transport hub, plus the market price, which rises as the market empties).
// Haul is counted in canal edges along linked canals, anyone's. As sim/rules.py.
// --------------------------------------------------------------------------- //

export const RESOURCES = ["clay", "wood", "stone"];

/** The six corners of a hex, named as edgeCorners names them. */
export function hexCorners(hk) {
  const [q, r] = parseKey(hk);
  const at = (j) => { const [dq, dr] = NEIGHBOURS[j % 6]; return hexKey(q + dq, r + dr); };
  return NEIGHBOURS.map((_, i) => cornerName([hk, at(i), at(i + 1)]));
}

/** The owner of the extractor at hk (a building that extracts, on a resource hex), else undefined. */
export function extractorOwner(state, hk) {
  const b = (state.buildings[hk] || [])[0];
  return b && state.board.hexes[hk].material && btype(state, b.type).extracts ? b.p : undefined;
}

/** The owner of a transport hub at hk: an inland port for the import market. */
export function hubOwner(state, hk) {
  const b = (state.buildings[hk] || [])[0];
  return b && btype(state, b.type).port ? b.p : undefined;
}

const marketTrack = (state) => String(state.config.marketTrack).split(",").map(Number).filter((n) => !Number.isNaN(n));

/** The price of the next import cube of resource r: the track rises as the market empties. */
export function marketPrice(state, r) {
  const track = marketTrack(state), left = state.supply?.[r] ?? track.length;
  return left > 0 ? track[track.length - left] : state.config.marketEmptyPrice;
}

/**
 * Canal-edge distances over linked canals (anyone's), as corner -> edges maps:
 * { ports: [{ from, owner, dist }], sources: [{ hex, material, owner, dist }] }.
 * Ports are the harbours (together) then transport hubs; sources are the
 * extractors with cubes left. Both in hexes.csv order.
 */
export function hauls(state, link = linkedNetwork(state), pi = state.current) {
  if (state.config.hauling === "tolls") return tollRoutes(state, link, pi);
  const adj = new Map();
  for (const ek of link.edges) {
    const [c1, c2] = edgeCorners(ek);
    if (!adj.has(c1)) adj.set(c1, []);
    if (!adj.has(c2)) adj.set(c2, []);
    adj.get(c1).push(c2); adj.get(c2).push(c1);
  }
  const walk = (sources) => {
    const dist = new Map(sources.map((c) => [c, 0])), queue = [...sources];
    while (queue.length) {
      const x = queue.shift();
      for (const y of adj.get(x) || []) if (!dist.has(y)) { dist.set(y, dist.get(x) + 1); queue.push(y); }
    }
    return dist;
  };
  const { hexes } = state.board;
  const harbourMap = state.board.harbourMap ?? Object.values(hexes).some((h) => h.harbour);
  const portAt = (c) => c.split("/").some((k) => (harbourMap ? hexes[k]?.harbour : hexes[k]?.shore));
  const ports = [{ from: "harbour", owner: undefined, dist: walk([...adj.keys()].filter(portAt)) }];
  const sources = [];
  for (const hk of Object.keys(hexes)) {
    const seeds = () => hexCorners(hk).filter((c) => adj.has(c));
    if (extractorOwner(state, hk) !== undefined && (state.cubes?.[hk] || 0) > 0) {
      sources.push({ hex: hk, material: hexes[hk].material, owner: extractorOwner(state, hk), dist: walk(seeds()) });
    } else if (hubOwner(state, hk) !== undefined) {
      ports.push({ from: hk, owner: hubOwner(state, hk), dist: walk(seeds()) });
    }
  }
  return { ports, sources };
}

// --------------------------------------------------------------------------- //
// Hauling "tolls" (stage 2, docs/next-version.md section 2): sources never run
// out; each resource comes the cheapest way over linked canals, paying the
// owner of every canal of someone else's, and for stone the bank as well.
// --------------------------------------------------------------------------- //

/** What n stumps add to a source's price: wearStep for every wearEvery stumps. */
export function wearAt(state, n) {
  const cfg = state.config;
  if (cfg.wearFree) return (cfg.wearStep || 0) * Math.max(0, n - cfg.wearFree + 1);   // the first wearFree loads at the plain price, then 1 more each
  return Math.floor(n / (cfg.wearEvery || 1)) * (cfg.wearStep || 0);
}

/** Where each resource comes from: [{ hex, owner, fee }]. Clay: any shore hex, free. */
function tollSources(state, r, pi, skip = null) {
  const out = [], cap = state.config.sourceLoads || 0;
  for (const [hk, h] of Object.entries(state.board.hexes)) {
    if (r === "clay") { if (h.shore) out.push({ hex: hk, owner: undefined, fee: 0 }); continue; }
    if (h.shore && state.config.importPrice > 0) out.push({ hex: hk, owner: undefined, fee: state.config.importPrice, wear: 0, import: true });
    const o = extractorOwner(state, hk);
    if (o !== undefined && h.material === r) {
      if (cap && ((state.wear || {})[hk] || 0) >= cap) continue;   // worked out
      if (skip && skip.has(hk)) continue;
      const wear = wearAt(state, (state.wear || {})[hk] || 0);
      out.push({ hex: hk, owner: o, fee: (o === pi ? 0 : state.config.extractionFee) + wear, wear });
    }
  }
  return out;
}

/**
 * Cheapest routes for player pi, per resource: a search over corners along
 * linked canals, starting at every source's corners at its fee. A canal of
 * someone else's costs tollPerCanal (tollMode "owner": the route is chosen the
 * same way, then charged once per owner); stone pays stoneBankToll a canal more,
 * on your own canals too. Returns { tolls, pi, best(resource, siteHex) }.
 */
export function tollRoutes(state, link = linkedNetwork(state), pi = state.current) {
  const cfg = state.config;
  const adj = new Map();
  for (const ek of link.edges) {
    const [c1, c2] = edgeCorners(ek);
    (adj.get(c1) || adj.set(c1, []).get(c1)).push([c2, ek]);
    (adj.get(c2) || adj.set(c2, []).get(c2)).push([c1, ek]);
  }
  const cache = {};
  const search = (r, skip = null) => {
    const ck = skip ? r + "|" + [...skip].sort().join(";") : r;
    if (cache[ck]) return cache[ck];
    const stone = r === "stone" && !(state.tech && hasTech(state, pi, "stoneboats"));
    const w = (ek) => (state.dug[ek] === pi ? 0 : cfg.tollPerCanal) + (stone ? cfg.stoneBankToll : 0);
    const dist = new Map(), prev = new Map(), from = new Map();
    const open = [];
    for (const src of tollSources(state, r, pi, skip)) {
      for (const c of hexCorners(src.hex)) {
        if (dist.has(c) && dist.get(c) <= src.fee) continue;
        dist.set(c, src.fee); from.set(c, src); prev.delete(c); open.push(c);
      }
    }
    // Small graphs and small weights: a simple label-correcting search is enough.
    while (open.length) {
      let i = 0;
      for (let j = 1; j < open.length; j++) if (dist.get(open[j]) < dist.get(open[i])) i = j;
      const c = open.splice(i, 1)[0], d = dist.get(c);
      for (const [n, ek] of adj.get(c) || []) {
        const nd = d + w(ek);
        if (!dist.has(n) || nd < dist.get(n)) { dist.set(n, nd); prev.set(n, [c, ek]); from.set(n, from.get(c)); open.push(n); }
      }
    }
    return (cache[ck] = { dist, prev, from });
  };
  const best = (r, hk, skip = null) => {
    const { dist, prev, from } = search(r, skip);
    let end = null;
    for (const c of hexCorners(hk)) if (dist.has(c) && (end === null || dist.get(c) < dist.get(end))) end = c;
    if (end === null) return null;
    const edges = [];
    for (let c = end; prev.has(c); c = prev.get(c)[0]) edges.push(prev.get(c)[1]);
    const src = from.get(end), stone = r === "stone";
    const owed = {};   // other players -> tolls
    let bank = 0;
    for (const ek of edges) {
      const o = state.dug[ek];
      if (stone) bank += cfg.stoneBankToll;
      if (o !== pi) owed[o] = (owed[o] || 0) + cfg.tollPerCanal;
    }
    if (cfg.tollMode === "owner") for (const o of Object.keys(owed)) owed[o] = cfg.tollPerCanal;
    const tolls = Object.values(owed).reduce((a, x) => a + x, 0);
    return { resource: r, kind: src.import ? "import" : "source", from: src.hex, owner: src.owner, fee: src.fee, wear: src.wear || 0, import: !!src.import, edges, owed, bank, tolls, cost: src.fee + tolls + bank };
  };
  return { tolls: true, pi, best };
}

/** Pay for a build's hauls: fees to sources' owners, tolls to canals' owners, the bank; Locks earn from the bank. */
function payTolls(state, p, picks) {
  const pi = state.players.indexOf(p);
  const housed = new Set();   // Toll house (technology): once per build for each owner
  const credit = (o, n, what) => {
    const q = state.players[o]; q.money += n; q.stats.rent = (q.stats.rent || 0) + n; q.stats[what] = (q.stats[what] || 0) + n;
    if (n > 0 && !housed.has(o) && state.tech && hasTech(state, o, "tollhouse")) { housed.add(o); q.money += 1; q.stats.tollhouse = (q.stats.tollhouse || 0) + 1; }
  };
  for (const x of picks) {
    p.stats.hauled[x.resource] = (p.stats.hauled[x.resource] || 0) + 1;
    if (x.import) p.stats.imports = (p.stats.imports || 0) + 1;
    if (x.owner !== undefined && x.resource !== "clay") {
      state.wear = state.wear || {}; state.wear[x.from] = (state.wear[x.from] || 0) + 1;
      if (x.owner === pi) p.stats.ownLoads = (p.stats.ownLoads || 0) + 1;
      else {
        const q = state.players[x.owner];
        credit(x.owner, x.fee + (x.extraWear || 0), "fees");
        q.renown = (q.renown || 0) + 1; q.stats.sold = (q.stats.sold || 0) + 1; p.stats.bought = (p.stats.bought || 0) + 1;
      }
    }
    for (const [o, n] of Object.entries(x.owed || {})) credit(Number(o), n, "tolls");
    // A Lock: every haul through a canal on its borders, its owner's included, pays its owner 1, from the bank.
    const paid = new Set();
    for (const ek of x.edges || []) {
      const e = state.board.edges[ek];
      for (const hk of [e.a, e.b]) {
        for (const b of state.buildings[hk] || []) {
          if (btype(state, b.type).lock && !paid.has(`${hk}|${ek}`)) { paid.add(`${hk}|${ek}`); credit(b.p, 1, "lockIncome"); }
        }
      }
    }
  }
}

/**
 * What a build at hk costs player pi:
 * { total, ok, picks: [{ resource, kind: "source" | "market", from, owner, edges, haul, price, fee }] }.
 * The terrain's build cost and the type's extra, plus for each resource the
 * type needs the cheapest connected cube: haul plus price. A source's price is
 * the extraction fee to its owner (nothing from your own); a market cube's is
 * the market price, plus the fee to a hub's owner if it comes through one. A
 * discount comes off the build and haul, never the prices. Ties go to sources
 * before the market, then hexes.csv order. Pass `haul` (from hauls()) to price
 * many sites at once.
 */
export function buildPrice(state, hk, typeId, pi = state.current, haul = undefined) {
  const h = state.board.hexes[hk];
  const cfg = state.config, bt = btype(state, typeId);
  const here = state.buildings[hk] || [];
  const storey = h.slots > 0 && here.length >= h.slots && !oldShell(state, hk, pi) ? state.config.storeyCost || 0 : 0;   // Second storey: the second building costs more
  const base = state.board.terrain[h.terrain].buildCost + bt.extraCost + storey;
  const off = state.turn?.pool?.buildDiscount || 0;
  // Scaffolding (technology): every site 1 less, never below 1.
  const site = (n) => (state.tech && n > 1 && hasTech(state, pi, "scaffolding") ? n - 1 : n);
  if (!cfg.materials || !bt.needs.length) return { total: site(Math.max(0, base - off)), ok: true, picks: [] };
  if (cfg.hauling === "tolls") {
    // A discount comes off the build, never the tolls and fees others are owed.
    const routes = haul?.tolls && haul.pi === pi ? haul : tollRoutes(state, linkedNetwork(state), pi);
    const picks = [];
    const ownWood = pi === state.current && state.turn?.abilities?.includes("ownwood");
    for (const r of bt.needs) {
      // Its own timber (card ability): the wood comes with the animal.
      if (r === "wood" && ownWood) { picks.push({ resource: r, kind: "own", edges: [], owed: {}, fee: 0, bank: 0, tolls: 0, cost: 0 }); continue; }
      let best = routes.best(r, hk);
      const capL = cfg.sourceLoads || 0;
      if (capL && best && r !== "clay") {
        const skip = new Set();
        for (let guard = 0; best && !best.import && best.owner !== undefined && guard < 20; guard++) {
          const used = picks.filter((x) => x.from === best.from && x.resource === r).length;
          if (((state.wear || {})[best.from] || 0) + used < capL) break;
          skip.add(best.from); best = routes.best(r, hk, skip);
        }
      }
      if (!best) return { total: Infinity, ok: false, picks };
      const dup = picks.filter((x) => x.from === best.from && x.resource === r).length;
      const n0 = (state.wear || {})[best.from] || 0;
      const extra = r === "clay" || best.import || best.owner === undefined ? 0 : wearAt(state, n0 + dup) - wearAt(state, n0);
      picks.push(extra ? { ...best, cost: best.cost + extra, extraWear: extra } : best);
    }
    // Prototype: one barge a build. A canal owner is paid once for a build, however many loads pass.
    if (cfg.tollsPerBuild) {
      const paidTo = new Set();
      for (let i = 0; i < picks.length; i++) {
        const x = picks[i]; let less = 0; const owed = { ...(x.owed || {}) };
        for (const o of Object.keys(owed)) { if (paidTo.has(o)) { less += owed[o]; delete owed[o]; } else paidTo.add(o); }
        if (less) picks[i] = { ...x, owed, tolls: x.tolls - less, cost: x.cost - less };
      }
    }
    // Barge (technology): one toll fewer on each build, off the largest owed.
    if (state.tech && hasTech(state, pi, "barge")) {
      const i = picks.findIndex((x) => x.tolls > 0);
      if (i >= 0) {
        const x = picks[i], owed = { ...x.owed };
        const o = Object.keys(owed).reduce((a, b) => (owed[b] > owed[a] ? b : a));
        const less = Math.min(cfg.tollPerCanal, owed[o]);
        owed[o] -= less;
        if (!owed[o]) delete owed[o];
        picks[i] = { ...x, owed, tolls: x.tolls - less, cost: x.cost - less, barge: less };
      }
    }
    return { total: site(Math.max(0, base - off)) + picks.reduce((a, x) => a + x.cost, 0), ok: true, picks };
  }
  const { ports, sources } = haul || hauls(state);
  const corners = hexCorners(hk);
  const near = (dist) => {
    const ds = corners.filter((c) => dist.has(c)).map((c) => dist.get(c));
    return ds.length ? Math.min(...ds) : undefined;
  };
  const picks = [];
  for (const r of bt.needs) {
    let best = null;
    const offer = (o) => { if (!best || o.haul + o.price < best.haul + best.price) best = o; };
    for (const src of sources) {
      if (src.material !== r) continue;
      const d = near(src.dist);
      if (d === undefined) continue;
      const fee = src.owner === pi ? 0 : cfg.extractionFee;
      offer({ resource: r, kind: "source", from: src.hex, owner: src.owner, edges: d, haul: cfg.haulPerEdge * d, price: fee, fee });
    }
    for (const port of ports) {
      const d = near(port.dist);
      if (d === undefined) continue;
      const fee = port.owner === undefined || port.owner === pi ? 0 : cfg.extractionFee;
      offer({ resource: r, kind: "market", from: port.from, owner: port.owner, edges: d, haul: cfg.haulPerEdge * d, price: marketPrice(state, r) + fee, fee });
    }
    if (!best) return { total: Infinity, ok: false, picks };
    picks.push(best);
  }
  const haulSum = picks.reduce((a, x) => a + x.haul, 0), priceSum = picks.reduce((a, x) => a + x.price, 0);
  return { total: Math.max(0, base + haulSum - off) + priceSum, ok: true, picks };
}

export function buildCost(state, hk, typeId) {
  return buildPrice(state, hk, typeId).total;
}

export function canalsAround(state, hk) {
  return Object.keys(state.dug).filter((k) => { const e = state.board.edges[k]; return e.a === hk || e.b === hk; }).length;
}

export function builtCount(state, pi, typeId) {
  return Object.values(state.buildings).flat().filter((b) => b.p === pi && b.type === typeId).length;
}

/** `haul` (from hauls()) prices many sites at once, as buildPrice. */
/** Does one of pi's own sea-linked canals run along a border of hk? */
export function ownCanalAt(state, hk, pi, link = linkedNetwork(state)) {
  const h = state.board.hexes[hk];
  return NEIGHBOURS.some(([dq, dr]) => {
    const ek = edgeKey(hk, hexKey(h.q + dq, h.r + dr));
    return state.dug[ek] === pi && link.edges.has(ek);
  });
}

export function canBuild(state, hk, typeId, haul = undefined, slotId = undefined) {
  const t = state.turn, p = currentPlayer(state), h = state.board.hexes[hk];
  const bt = btype(state, typeId);
  if (!h) return fail("no such hex");
  if (typeId !== undefined && !state.buildingTypes.some((b) => b.id === typeId)) return fail(`no building type ${typeId}`);
  if (t.phase !== "resolve" || (t.pool.build || 0) < 1) return fail("no build available");
  if (!state.board.terrain[h.terrain].buildable || h.slots <= 0) return fail("not a building site");
  const here = state.buildings[hk] || [];
  // Second storey (technology): one more building on a hex where you have one.
  const storey = state.tech && here.length === h.slots && h.slots > 0 && here.some((b) => b.p === state.current)
    && here.filter((b) => b.p === state.current).length < 2 && hasTech(state, state.current, "storey");
  const shell = storey ? null : oldShell(state, hk);
  if (here.length >= h.slots && !storey && !shell) return fail("no free slot");
  if (h.isKey && state.config.villageSlots > 0 && here.some((b) => b.p === state.current)) return fail("you already have a building in this village");
  if (inlandClosed(state) && isInland(state, hk)) return fail("inland: closed until the inland milestone");
  if (state.config.buildNeedsNetwork && !networkHexes(state).has(hk)) return fail("must be on the canal network");
  if (state.config.buildNeedsOwnCanal && !ownCanalAt(state, hk, state.current)) return fail("you may build only where one of your own linked canals runs");
  if (bt.site && h.material !== bt.site) return fail(`a ${bt.name} goes only on a ${TERRAIN_WORD[bt.site]}`);
  if (state.config.sourceFirst && bt.extracts && here.length > (shell ? 1 : 0)) return fail(`a ${bt.name} must be the first building on its hex`);
  if (canalsAround(state, hk) < bt.minCanals) return fail(`${bt.name} needs ${bt.minCanals}+ canals around it`);
  if (state.tech) {
    const list = buildSlots(state, state.current, bt.id);
    if (!list.length) return fail(`no ${bt.name} left on your board`);
    if (!pickSlot(state, state.current, bt.id, slotId)) {
      return fail(slotId && !list.some((x) => x.id === slotId) ? `no ${bt.name} in slot ${slotId}`
        : `no ${bt.name} next to an open slot: a leap costs ${state.config.techLeapCost} pearl`);
    }
  } else if (bt.supply && builtCount(state, state.current, bt.id) >= bt.supply) return fail(`no ${bt.name} left in your supply`);
  const price = buildPrice(state, hk, bt.id, state.current, haul);
  if (!price.ok) return fail(`no ${bt.needs.join(" or ")} can reach this site`);
  if (p.money < price.total) return fail("not enough money");
  return OK;
}

/**
 * A better shell (Hermit crabs): the building of pi's that would come off so that
 * another can go where every place is taken; the one worth least. Null where the
 * trait has nothing to do. A second storey, where there is that craft, comes first.
 */
export function oldShell(state, hk, pi = state.current) {
  if (!isFamily(state, pi, "hermits")) return null;
  const h = state.board.hexes[hk], here = state.buildings[hk] || [], mine = here.filter((b) => b.p === pi);
  if (!h || h.isKey || h.slots <= 0 || here.length < h.slots) return null;
  if (here.length === h.slots && mine.length === 1 && hasTech(state, pi, "storey")) return null;
  return mine.filter((b) => !btype(state, b.type).extracts)
    .reduce((a, b) => (!a || buildingVP(state, hk, b) < buildingVP(state, hk, a) ? b : a), null);
}

export function build(state, hk, typeId, slotId = undefined) {
  const ok = canBuild(state, hk, typeId, undefined, slotId);
  if (!ok.ok) return ok;
  const bt = btype(state, typeId);
  const t = state.turn, p = currentPlayer(state), h = state.board.hexes[hk];
  const slot = state.tech ? pickSlot(state, state.current, bt.id, slotId) : null;
  const price = buildPrice(state, hk, bt.id);
  const cost = price.total, shell = oldShell(state, hk);
  t.pool.build--;
  p.money -= cost; p.stats.spent += cost; p.stats.builds++;
  // Hauling "tolls": pay each source's owner, each canal's owner and the bank; a Lock's owner earns from the bank.
  if (state.config.hauling === "tolls") payTolls(state, p, price.picks);
  // Take each cube: off its extractor, or from the import market; pay its price.
  else for (const x of price.picks) {
    p.stats.hauled[x.kind === "market" ? `${x.resource} (import)` : x.resource] = (p.stats.hauled[x.kind === "market" ? `${x.resource} (import)` : x.resource] || 0) + 1;
    if (x.kind === "source") state.cubes[x.from]--;
    else if (state.supply[x.resource] > 0) state.supply[x.resource]--;
    if (x.fee && x.owner !== undefined && x.owner !== state.current) {
      const o = state.players[x.owner];
      o.money += x.fee; o.stats.rent = (o.stats.rent || 0) + x.fee;
    }
  }
  if (shell) { state.buildings[hk] = state.buildings[hk].filter((b) => b !== shell); gain(p, OLD_SHELL); countTrait(p); }
  (state.buildings[hk] ||= []).push({ p: state.current, type: bt.id });
  if (state.config.materials && bt.extracts && h.material) state.cubes[hk] = bt.yield;
  p.stats.builtByType[bt.id] = (p.stats.builtByType[bt.id] || 0) + 1;
  const inc = buildIncome(state, bt.id, slot?.id);
  p.income += inc;
  const extras = [`+${inc} income`];
  if (slot) {
    p.taken.push(slot.id);
    const sector = techSlot(state, slot.id).sector;
    const got = claimCapstones(state, state.current);
    if (got.length) extras.push(got.map((k) => `the ${CAPSTONES[k]?.name || k} capstone`).join(", "));
    if (techSlot(state, slot.id).tech === "survey" && techLevel(state) >= 2) {
      p.handSize = Math.min(state.config.handSizeCap || Infinity, p.handSize + 1);
      extras.push(`Survey: hand size ${p.handSize}`);
    }
    if (slot.leap) { p.pearls -= state.config.techLeapCost; p.stats.pearlsSpent = (p.stats.pearlsSpent || 0) + state.config.techLeapCost; }
    extras.push(`from slot ${slot.id} (${techSlot(state, slot.id).sector})${slot.leap ? `, a leap for ${state.config.techLeapCost} pearl` : ""}`);
  }
  if (h.isKey && (state.buildings[hk] || []).filter((b) => b.p === state.current).length === 1) {
    const n = villageKeys(state, hk);
    p.keys += n; extras.push(`key tile: +${n} key${n > 1 ? "s" : ""}`);
  }
  const tok = state.tokens?.[hk];
  if (tok && state.tokenClaimed?.[hk] === undefined) {
    (state.tokenClaimed ||= {})[hk] = state.current;
    const fx = {};
    for (const x of parseEffects(tok.code)) fx[x.kind] = (fx[x.kind] || 0) + x.n;
    applyEffects(state, p, fx);
    extras.push(`${tok.name}: ${tok.code}`);
  }
  if (bt.moneyPerCanal) { const m = bt.moneyPerCanal * canalsAround(state, hk); gain(p, m); extras.push(`+${m} money`); }
  if (bt.handSize) {
    p.handSize = Math.min(state.config.handSizeCap, p.handSize + bt.handSize);
    extras.push(`hand size ${p.handSize}`);
  }
  if (shell) extras.push(`in place of their ${btype(state, shell.type).name}, +${OLD_SHELL} money`);
  if (price.picks.length) extras.unshift(price.picks.map((x) => cubeNote(state, x)).join("; "));
  if (state.config.materials && h.material && state.config.hauling !== "tolls") {
    extras.push(bt.extracts ? `${bt.yield} ${h.material} on the hex` : `the ${TERRAIN_WORD[h.material]} is used up`);
  }
  if (bt.freeDig) { t.pool.dig = (t.pool.dig || 0) + bt.freeDig; t.pool.freeDig = (t.pool.freeDig || 0) + bt.freeDig; }
  t.actions.push({ type: "build", hex: hk, building: bt.id, cost, cubes: price.picks.length ? price.picks.map((x) => `${x.resource}:${x.from ?? "own"}`) : undefined });
  log(state, `${p.name} builds ${state.buildingTypes.length > 1 ? `a ${bt.name} ` : ""}on ${hk} for ${cost} (${extras.join(", ")}).`);
  checkPrizes(state);
  return OK;
}

/**
 * First-act prizes (state-of-play 3.2), rule firstActPrizes "id:code,...":
 * public "first to" goals that only the first act can win; the first player
 * to reach one takes its code. builds3: three buildings; marsh: a canal on a
 * marsh's border; wharf: a Wharf; harbours2: canals at two harbours' mouths.
 */
export const PRIZES = {
  builds3: { name: "First to three buildings", met: (s, pi) => Object.values(s.buildings).flat().filter((b) => b.p === pi).length >= 3 },
  marsh: { name: "First canal beside a marsh", met: (s, pi) => Object.keys(s.dug).some((ek) => s.dug[ek] === pi && [s.board.edges[ek].a, s.board.edges[ek].b].some((hk) => s.board.hexes[hk]?.feature === "marsh")) },
  wharf: { name: "First Wharf", met: (s, pi) => Object.values(s.buildings).flat().some((b) => b.p === pi && b.type === "wharf") },
  reach5: { name: "First to open five hexes", met: (s, pi) => reach(s, pi) >= 5 },
};
export function prizeList(state) {
  return String(state.config.firstActPrizes || "").split(",").map((x) => x.trim()).filter(Boolean)
    .map((x) => { const [id, code] = x.split(":"); return { id: id.trim(), code: (code || "").trim(), ...(PRIZES[id.trim()] || {}) }; })
    .filter((x) => x.met);
}
/** Keys a player takes for a first building in this village (0 if not a village). */
export const villageKeys = (state, hk) => { const h = state.board.hexes[hk]; return !h?.isKey ? 0 : h.band === "highland" ? state.config.keysPerHighland ?? 1 : 1; };
export const prizesOpen = (state) => (state.config.tides && state.config.inlandMilestone !== "none" ? (state.tide || 1) < 2 : !state.inlandOpen);
export function checkPrizes(state) {
  if (!state.config.firstActPrizes || !state.turn || !prizesOpen(state)) return;
  const pi = state.current, p = state.players[pi];
  for (const x of prizeList(state)) {
    if ((state.prizes ||= {})[x.id] !== undefined || !x.met(state, pi)) continue;
    state.prizes[x.id] = pi;
    const fx = {};
    for (const e of parseEffects(x.code)) fx[e.kind] = (fx[e.kind] || 0) + e.n;
    applyEffects(state, p, fx);
    log(state, `${p.name} wins the prize "${x.name}": ${x.code}.`);
  }
}

export const TERRAIN_WORD = { clay: "clay bed", wood: "forest", stone: "mountain" };

/** "wood from 5,3: 2 edges, 1 to Ana" / "clay imported at 2 via the harbour: 3 edges" — logs and tooltips. */
export function cubeNote(state, x) {
  if (Array.isArray(x.edges)) {   // hauling "tolls"
    if (x.kind === "own") return `${x.resource} of its own, free`;
    const parts = [];
    if (x.fee && x.owner !== undefined) parts.push(`${x.fee} to ${state.players[x.owner].name}`);
    for (const [o, n] of Object.entries(x.owed || {})) parts.push(`${n} toll${n === 1 ? "" : "s"} to ${state.players[o].name}`);
    if (x.bank) parts.push(`${x.bank} to the bank`);
    const n = x.edges.length;
    return `${x.resource} from ${x.from}, ${n} canal${n === 1 ? "" : "s"}${parts.length ? `: ${parts.join(", ")}` : ", free"}`;
  }
  const edges = `${x.edges} edge${x.edges === 1 ? "" : "s"}`;
  const who = x.fee && x.owner !== undefined && x.owner !== state.current ? `, ${x.fee} to ${state.players[x.owner].name}` : "";
  if (x.kind === "market") {
    const via = x.from === "harbour" ? "the harbour" : `the hub at ${x.from}`;
    return `${x.resource} imported at ${x.price - (who ? x.fee : 0)} via ${via}: ${edges}${who}`;
  }
  return `${x.resource} from ${x.from}: ${edges}${who}`;
}

/** End-game VP of building `b` at hk. */
export function buildingVP(state, hk, b) {
  const bt = btype(state, b.type);
  const h = state.board.hexes[hk];
  let vp = (bt.vp === "base" ? state.config.vpPerBuilding : bt.vp) + (featureOf(state, hk)?.vpBonus || 0);
  if (bt.vpPerNeighbour) {
    let bonus = 0;
    for (const [dq, dr] of NEIGHBOURS) bonus += bt.vpPerNeighbour * (state.buildings[hexKey(h.q + dq, h.r + dr)] || []).length;
    vp += bt.neighbourCap ? Math.min(bonus, bt.neighbourCap) : bonus;
  }
  return vp;
}

export function buyCost(state, uid) {
  const d = def(state, uid);
  // Guild (technology): tier-2 cards cost you 2 less.
  const guild = state.tech && deckTier(d.deck) > 1 && hasTech(state, state.current, "guild") ? 2 : 0;
  return Math.max(0, d.cost - (state.turn?.pool?.buyDiscount || 0) - guild);
}

/** Pearls a card costs besides its shells; no discount touches them. */
export const pearlPrice = (state, uid) => def(state, uid).pearls || 0;

/** What putting a bought card on top of the draw pile adds (rule buyOnTopCost), or null if not allowed. */
export function topCost(state) {
  const c = state.config.buyOnTopCost;
  if (c === undefined || c === null || c < 0) return null;
  if (state.turn?.abilities?.includes("tohand")) return null;   // it is coming to your hand
  return state.turn?.pool?.freeTop ? 0 : c;
}

export function canBuy(state, slot, top = false) {
  const t = state.turn, p = currentPlayer(state);
  const uid = marketCards(state)[slot];
  if (!uid) return fail("empty slot");
  if (t.phase !== "resolve" || (t.pool.buy || 0) < 1) return fail("no buy available");
  if (top && topCost(state) === null) return fail("bought cards go to the discard pile");
  if (top && def(state, uid).abilities?.includes("fleeting")) return fail("it leaves the game once it has arrived");
  if ((p.pearls || 0) < pearlPrice(state, uid)) return fail(`needs ${pearlPrice(state, uid)} pearl${pearlPrice(state, uid) === 1 ? "" : "s"}`);
  if (p.money < buyCost(state, uid) + (top ? topCost(state) : 0)) return fail("not enough money");
  return OK;
}

/** Buy the card in a market slot; `top`: pay topCost more and put it on top of your draw pile. */
export function buy(state, slot, top = false) {
  const ok = canBuy(state, slot, top);
  if (!ok.ok) return ok;
  const t = state.turn, p = currentPlayer(state);
  const uid = marketCards(state)[slot];
  const d = def(state, uid);
  const extra = top ? topCost(state) : 0;
  const cost = buyCost(state, uid) + extra;
  t.pool.buy--;
  p.money -= cost; p.stats.spent += cost; p.stats.buys++;
  const pearls = d.pearls || 0;
  if (pearls) { p.pearls -= pearls; p.stats.pearlsSpent = (p.stats.pearlsSpent || 0) + pearls; }
  turnUpMark(state, uid, state.current);
  const toHand = !!t.abilities?.includes("tohand");   // card ability: it comes to your hand
  const fleeting = !!d.abilities?.includes("fleeting");
  if (fleeting) state.trash.push(uid);
  else if (top) { p.draw.push(uid); p.stats.onTop = (p.stats.onTop || 0) + 1; } else (toHand ? p.hand : p.discard).push(uid);
  leaveMarket(state, slot);
  t.actions.push({ type: "buy", card: d.id, cost, ...(top ? { top: true } : {}) });
  log(state, `${p.name} buys ${displayName(d)} for ${cost}${pearls ? ` and ${pearls} pearl${pearls === 1 ? "" : "s"}` : ""}${top ? `, onto their draw pile (+${extra})` : toHand && !fleeting ? ", to their hand" : ""}.`);
  arrive(state, d);
  return OK;
}

/** Take a card out of the market slot it is in, and refill. */
function leaveMarket(state, slot) {
  const m = state.market, p = currentPlayer(state);
  if (slot < m.display.length) { m.display.splice(slot, 1); m.bought.coastal = true; }
  else if (slot < m.display.length + m.inlandDisplay.length) { m.inlandDisplay.splice(slot - m.display.length, 1); m.bought.inland = true; }
  else p.reserved.splice(slot - m.display.length - m.inlandDisplay.length, 1);
  restock(state);
  checkTides(state);
}

/** What a card does the moment it is hired (its `arrives` line), into this turn. */
function arrive(state, d) {
  if (!d.arrives) return;
  const p = currentPlayer(state), t = state.turn, fx = {};
  for (const x of d.arrives) {
    if (x.gift) t.gift = { of: x.gift, max: x.max };
    fx[x.kind] = (fx[x.kind] || 0) + x.n;
  }
  log(state, `${displayName(d)} arrives: ${d.arrivesText}.`);
  applyEffects(state, p, fx);
}

/** May this market card come free with the one just hired (an Ant Queen's companion)? */
export function canTakeGift(state, slot) {
  const t = state.turn, uid = marketCards(state)[slot];
  if (t?.phase !== "resolve" || !((t.pool.gift || 0) > 0) || !t.gift) return fail("nothing comes free");
  if (!uid) return fail("empty slot");
  const d = def(state, uid);
  return d.kind === t.gift.of && d.cost <= t.gift.max && !d.pearls ? OK : fail(`a ${t.gift.of} card costing ${t.gift.max} or less`);
}

/** Take it: to your discard pile, for nothing. It has arrived too, if it does anything then. */
export function takeGift(state, slot) {
  const ok = canTakeGift(state, slot);
  if (!ok.ok) return ok;
  const t = state.turn, p = currentPlayer(state), uid = marketCards(state)[slot], d = def(state, uid);
  t.pool.gift--;
  turnUpMark(state, uid, state.current);
  p.stats.buys++;
  (d.abilities?.includes("fleeting") ? state.trash : p.discard).push(uid);
  leaveMarket(state, slot);
  t.actions.push({ type: "buy", card: d.id, cost: 0, gift: true });
  log(state, `${displayName(d)} comes too, for nothing.`);
  arrive(state, d);
  return OK;
}

// --------------------------------------------------------------------------- //
// Sending home from the fair, and marks in it (docs/species-and-cards.md 15, 16)
// --------------------------------------------------------------------------- //

/** Whether a market slot shows a card in a fair, not one somebody reserved. */
const inFair = (state, slot) => Number.isInteger(slot) && slot >= 0 && slot < state.market.display.length + state.market.inlandDisplay.length;

/** An animal goes home: out of the game, and another takes its place. */
function sendAway(state, slot) {
  const uid = marketCards(state)[slot], p = currentPlayer(state);
  turnUpMark(state, uid, state.current);
  state.market.gone.push(uid);
  p.stats.sentHome = (p.stats.sentHome || 0) + 1;
  leaveMarket(state, slot);
}

/** May the card played send this animal home to pay its boost? */
export function canSendHome(state, slot) {
  const t = state.turn;
  if (t?.phase !== "resolve" || !((t.pool.home || 0) > 0)) return fail("nobody to send home");
  if (!inFair(state, slot)) return fail("not an animal in the market");
  // What it pays for must still be of use: "2 off a card" is for before you buy.
  if (state.defs[t.homeFor].boost.every((e) => e.kind === "buyDiscount") && !((t.pool.buy || 0) > 0)) return fail("send it home before you buy");
  return OK;
}

/** Send it home; the boost of the card played comes once for it. */
export function sendHome(state, slot) {
  const ok = canSendHome(state, slot);
  if (!ok.ok) return ok;
  const t = state.turn, p = currentPlayer(state), d = def(state, marketCards(state)[slot]), fx = {};
  t.pool.home--;
  for (const e of state.defs[t.homeFor].boost) fx[e.kind] = (fx[e.kind] || 0) + e.n;
  t.actions.push({ type: "home", card: d.id });
  log(state, `${p.name} sends ${displayName(d)} home from the market.`);
  sendAway(state, slot);
  applyEffects(state, p, fx);
  return OK;
}

/** May this animal be followed: its first line done, and then sent home (the Bellwether)? */
export function canFollow(state, slot) {
  const t = state.turn;
  if (t?.phase !== "resolve" || !((t.pool.follow || 0) > 0)) return fail("nobody to follow");
  if (!inFair(state, slot)) return fail("not an animal in the market");
  return def(state, marketCards(state)[slot]).base.length ? OK : fail("it has no first line to follow");
}

/** Do its first line, as when two cards are played at once: no boost, but what it may do holds. Then it goes home. */
export function follow(state, slot) {
  const ok = canFollow(state, slot);
  if (!ok.ok) return ok;
  const t = state.turn, p = currentPlayer(state), d = def(state, marketCards(state)[slot]);
  t.pool.follow--;
  if (d.digAnywhere) t.digAnywhere = t.digAnywhere && t.digAnywhere !== d.digAnywhere ? "any" : d.digAnywhere;
  const may = (d.abilities || []).filter((a) => a !== "oneday" && a !== "fleeting");
  if (may.length) t.abilities = [...new Set([...(t.abilities || []), ...may])];
  if (may.includes("alone")) { t.discards = [...t.discards, ...p.hand]; p.stats.discarded += p.hand.length; p.discard.push(...p.hand); p.hand = []; }
  t.actions.push({ type: "follow", card: d.id });
  log(state, `${p.name} follows ${displayName(d)}, and it goes home.`);
  sendAway(state, slot);
  applyEffects(state, p, resolveEffects(d, 0));
  return OK;
}

/**
 * The four marks a family has, face down until another family hires, sends home
 * or marks the animal one lies on: then its owner takes what it says, and it is
 * spent. Hired by its owner, or gone by itself, it goes back to them unused.
 * state.marks: market card uid -> { p, token }. A player's `tokens` are those
 * still in hand (none written until the first is laid).
 */
export const MARKS = { three: { money: 3 }, two: { money: 2 }, pearl: { pearl: 1 }, blank: {} };
export const tokensOf = (p) => p.tokens || Object.keys(MARKS);

export function canMark(state, slot, token = tokensOf(currentPlayer(state))[0]) {
  const t = state.turn;
  if (t?.phase !== "resolve" || !((t.pool.mark || 0) > 0)) return fail("no mark to lay");
  if (!inFair(state, slot)) return fail("not an animal in the market");
  if (!token || !tokensOf(currentPlayer(state)).includes(token)) return fail("you have no such mark left");
  return state.marks?.[marketCards(state)[slot]]?.p === state.current ? fail("your mark is on it already") : OK;
}

/** Lay one of your marks on an animal in the market. One mark a card: another family's there is turned up first. */
export function mark(state, slot, token) {
  const ok = canMark(state, slot, token);
  if (!ok.ok) return ok;
  const t = state.turn, p = currentPlayer(state), uid = marketCards(state)[slot], d = def(state, uid);
  t.pool.mark--;
  log(state, `${p.name} lays a mark on ${displayName(d)}.`);
  turnUpMark(state, uid, state.current);
  p.tokens = tokensOf(p).filter((x) => x !== token);
  (state.marks ||= {})[uid] = { p: state.current, token };
  p.stats.marks = (p.stats.marks || 0) + 1;
  t.actions.push({ type: "mark", card: d.id });
  return OK;
}

/** The marked animal is taken by seat `by` (null: it walked off): pay the mark, or hand it back. */
function turnUpMark(state, uid, by) {
  const m = state.marks?.[uid];
  if (!m) return;
  delete state.marks[uid];
  const o = state.players[m.p], name = displayName(def(state, uid));
  if (by === null || by === m.p) {
    o.tokens = Object.keys(MARKS).filter((x) => x === m.token || o.tokens.includes(x));   // in their own order, which tells nothing
    log(state, `${o.name} takes back the mark on ${name}, unseen.`);
    return;
  }
  const { money = 0, pearl = 0 } = MARKS[m.token];
  const got = Math.min(pearl, Math.max(0, pearlCapOf(state, o) - (o.pearls || 0)));
  if (money) gain(o, money);
  if (got) o.pearls = (o.pearls || 0) + got;
  o.stats.marksPaid = (o.stats.marksPaid || 0) + 1;
  log(state, `${o.name}'s mark on ${name} is turned up: ${money ? `${money} money` : pearl ? (got ? "a pearl" : "a pearl, but there is no room for it") : "a blank"}.`);
}

/** The game as seat `you` may see it: the others' marks face down, whether laid or in hand. */
export function coverMarks(state, you) {
  if (!state.marks && !state.players.some((p) => p.tokens)) return state;
  return { ...state,
    marks: Object.fromEntries(Object.entries(state.marks || {}).map(([uid, m]) => [uid, m.p === you ? m : { p: m.p, token: null }])),
    players: state.players.map((p, i) => (i === you || !p.tokens ? p : { ...p, tokens: p.tokens.map(() => null) })) };
}

/** In a copy of the game: the others' marks dealt again at random among those not yet spent. */
export function redealMarks(state, me, rnd) {
  const laid = Object.values(state.marks || {});
  state.players.forEach((p, i) => {
    const out = laid.filter((m) => m.p === i);
    if (i === me || !out.length) return;
    const all = [...p.tokens, ...out.map((m) => m.token)];
    for (const m of out) m.token = all.splice(Math.floor(rnd() * all.length), 1)[0];
    p.tokens = Object.keys(MARKS).filter((x) => all.includes(x));
  });
}

/** Lodge seats a card may open for you: within reach, without a leap. */
export function seatChoices(state) {
  if (!state.tech || state.turn?.phase !== "resolve" || !((state.turn.pool.seat || 0) > 0)) return [];
  const pi = state.current, taken = state.players[pi].taken || [];
  return state.tech.slots.filter((x) => !taken.includes(x.id) && ringOpen(state, x) && slotReachable(state, pi, x.id)).map((x) => x.id);
}

/** Open one: its craft and income are yours, and its building goes back to the box. */
export function openSeat(state, slotId) {
  if (!seatChoices(state).includes(slotId)) return fail("not a seat you can open");
  const t = state.turn, p = currentPlayer(state), x = techSlot(state, slotId), extras = [];
  t.pool.seat--;
  p.taken.push(slotId);
  const inc = x.income + (x.tech === "granary" && techLevel(state) >= 1 ? 1 : 0);
  p.income += inc;
  if (inc) extras.push(`+${inc} income`);
  if (x.tech === "survey" && techLevel(state) >= 2) {
    p.handSize = Math.min(state.config.handSizeCap || Infinity, p.handSize + 1);
    extras.push(`hand size ${p.handSize}`);
  }
  const got = claimCapstones(state, state.current);
  if (got.length) extras.push(got.map((k) => `the ${CAPSTONES[k]?.name || k} capstone`).join(", "));
  t.actions.push({ type: "seat", slot: slotId });
  log(state, `${p.name} opens the seat of ${x.name}${extras.length ? ` (${extras.join(", ")})` : ""}.`);
  checkPrizes(state);
  return OK;
}

/** source: "hand" | "discard" */
export function canTrash(state, uid, source) {
  const t = state.turn, p = currentPlayer(state);
  if (t.phase !== "resolve") return fail("not resolving");
  const list = source === "hand" ? p.hand : p.discard;
  if (!list.includes(uid)) return fail("card not there");
  const specific = source === "hand" ? "trashHand" : "trashDiscard";
  if ((t.pool[specific] || 0) + (t.pool.trashAny || 0) < 1) return fail("no trash available");
  if (def(state, uid).abilities?.includes("elder")) return fail("an Elder never leaves the family");
  if (state.config.trashFloor > 0 && ownedCards(p).length <= state.config.trashFloor) return fail(`no trashing below ${state.config.trashFloor} cards`);
  return OK;
}

export function trash(state, uid, source) {
  const ok = canTrash(state, uid, source);
  if (!ok.ok) return ok;
  const t = state.turn, p = currentPlayer(state);
  const specific = source === "hand" ? "trashHand" : "trashDiscard";
  if (t.pool[specific] > 0) t.pool[specific]--; else t.pool.trashAny--;
  if (source === "hand") p.hand = p.hand.filter((u) => u !== uid);
  else p.discard = p.discard.filter((u) => u !== uid);
  state.trash.push(uid);
  p.stats.trashed++;
  const d = def(state, uid);
  t.actions.push({ type: "trash", card: d.id, source });
  log(state, `${p.name} trashes ${displayName(d)} from ${source}.`);
  return OK;
}

/** Players with an empty hand (everything trashed) may pass. */
// --------------------------------------------------------------------------- //
// Pearls (docs/core-loop.md): a bonus for ending a turn without discarding,
// spent from a small menu on a later turn. As sim/rules.py spend_pearl.
// --------------------------------------------------------------------------- //

export const PEARL_ROLE_POOL = { dig: "dig", build: "build", buy: "buy" };

/** Pearls this menu choice costs. */
export const pearlCost = (state, kind) => (kind === "action" ? state.config.pearlActionCost : kind === "secondwind" ? 3 : 1);

/** Spaces for the next pearl: the base, plus pearls used / divisor, plus a
 * step per pearl held and per card of hand size above the start. As sim/rules.py pearl_need. */
export function pearlNeed(state, p) {
  const c = state.config;
  let need = c.pearlThreshold + c.pearlStoredStep * (p.pearls || 0) + c.pearlHandStep * Math.max(0, p.handSize - c.handSize);
  if (c.pearlUsedDivisor) need += Math.floor((p.stats?.pearlsSpent || 0) / c.pearlUsedDivisor);
  if (state.tech && hasTech(state, state.players.indexOf(p), "diving")) need -= 1;
  return Math.max(1, need);
}

/** One space per card kept; at the threshold a pearl, and the marker resets.
 * With no room for a pearl, the marker waits at the threshold. */
function advancePearlTrack(state, p, kept) {
  if (kept <= 0) return;
  const need = pearlNeed(state, p);
  p.pearlTrack = (p.pearlTrack || 0) + kept;
  if (p.pearlTrack >= need) {
    if ((p.pearls || 0) < pearlCapOf(state, p)) {
      p.pearls = (p.pearls || 0) + 1;
      p.pearlTrack = 0;
      log(state, `${p.name} keeps ${kept} card${kept === 1 ? "" : "s"}: the pearl track fills, a pearl (${p.pearls}).`);
      return;
    }
    p.pearlTrack = need;
  }
  log(state, `${p.name} keeps ${kept} card${kept === 1 ? "" : "s"}: pearl track ${p.pearlTrack}/${need}.`);
}

/**
 * Spend pearls while resolving: "money" (1 pearl: pearlMoney money), "redraw"
 * with a hand card's uid (1 pearl: that card to your discard pile, draw one),
 * or "action" (pearlActionCost pearls: one more of the played card's action).
 */
export function spendPearl(state, kind, uid) {
  const t = state.turn, p = currentPlayer(state), cfg = state.config;
  if (!cfg.pearls) return fail("no pearls in this game");
  if (t.phase !== "resolve") return fail("play a card first");
  const cost = pearlCost(state, kind);
  if ((p.pearls || 0) < cost) return fail(`needs ${cost} pearl${cost === 1 ? "" : "s"}`);
  if (kind === "money") {
    // Lustre (technology): a pearl is worth 3.
    const worth = hasTech(state, state.current, "lustre") ? Math.max(3, cfg.pearlMoney + 1) : cfg.pearlMoney;
    p.money += worth;
    log(state, `${p.name} cashes a pearl for ${worth}.`);
  } else if (kind === "secondwind") {
    if (!hasTech(state, state.current, "secondwind")) return fail("needs the Second wind technology");
    if (t.secondWindUsed) return fail("one second card a turn");
    if (!p.hand.length) return fail("no card left to play");
    t.secondWind = true; t.secondWindUsed = true;
    t.phase = "choose";
    log(state, `${p.name} spends ${cost} pearls for a second card (Second wind).`);
  } else if (kind === "action") {
    const role = def(state, t.played).role, pool = PEARL_ROLE_POOL[role];
    if (!pool) return fail("only a dig, build or buy card can take an extra action");
    t.pool[pool] = (t.pool[pool] || 0) + 1;
    log(state, `${p.name} spends ${cost} pearls for another ${role}.`);
  } else if (kind === "reserve") {
    // Reserve (technology): a display card set aside; only you may buy it. uid: its market slot.
    if (!hasTech(state, state.current, "reserve")) return fail("needs the Reserve technology");
    const m = state.market, slot = Number(uid);
    if (!(slot >= 0 && slot < m.display.length + m.inlandDisplay.length)) return fail("not a display card");
    const card = slot < m.display.length ? m.display.splice(slot, 1)[0] : m.inlandDisplay.splice(slot - m.display.length, 1)[0];
    turnUpMark(state, card, state.current);
    (p.reserved ||= []).push(card);
    restock(state);
    log(state, `${p.name} spends a pearl to reserve ${displayName(def(state, card))}.`);
  } else if (kind === "redraw") {
    if (!p.hand.includes(uid)) return fail("that card is not in your hand");
    p.hand = p.hand.filter((u) => u !== uid);
    p.discard.push(uid);
    drawTo(state, p, p.hand.length + 1);
    log(state, `${p.name} spends a pearl to redraw a card.`);
  } else return fail(`no pearl choice ${kind}`);
  p.pearls -= cost;
  p.stats.pearlsSpent = (p.stats.pearlsSpent || 0) + cost;
  return OK;
}

/**
 * Forage instead of playing a card: discard one card face down for forageOne
 * money, or the whole hand (uid "hand") for forageHand. The turn ends; no
 * pearl track progress. brainstorm-stage-3.md 6.3
 */
export function canForage(state, uid) {
  const t = state.turn, p = currentPlayer(state), cfg = state.config;
  if (state.over || t?.phase !== "choose") return fail("not choosing a card");
  if (t.secondWind) return fail("play your second card");
  const held = heldTo(state);   // committed: that card, or with the paw the whole hand
  if (held && uid !== held.uid && !(held.paw && uid === "hand")) return fail(held.paw ? "forage with the card you committed, or your whole hand" : "you may forage only with the card you committed");
  if (uid === "hand") return cfg.forageHand > 0 && p.hand.length ? OK : fail("no foraging with the whole hand");
  if (!(cfg.forageOne > 0)) return fail("no foraging");
  return p.hand.includes(uid) ? OK : fail("card not in hand");
}

export function forage(state, uid) {
  const ok = canForage(state, uid);
  if (!ok.ok) return ok;
  const t = state.turn, p = currentPlayer(state), cfg = state.config;
  const cards = uid === "hand" ? [...p.hand] : [uid];
  const amount = uid === "hand" ? cfg.forageHand : cfg.forageOne;
  p.hand = p.hand.filter((u) => !cards.includes(u));
  p.discard.push(...cards);
  gain(p, amount);
  p.stats.turns++;
  p.stats.forage = (p.stats.forage || 0) + 1;
  t.phase = "resolve";
  t.forage = true;
  t.discards = [];
  t.pool = NEW_POOL();
  t.actions.push({ type: "forage", cards: cards.length, money: amount });
  log(state, uid === "hand"
    ? `${p.name} forages with their whole hand (${cards.length} cards) for ${amount}.`
    : `${p.name} forages: a card face down for ${amount}.`);
  return endTurn(state);
}

export function pass(state) {
  const t = state.turn;
  if (t.phase !== "choose" || currentPlayer(state).hand.length) return fail("can only pass with an empty hand");
  t.phase = "resolve";
  t.pool = NEW_POOL();
  return endTurn(state);
}

export function endTurn(state) {
  const t = state.turn, p = currentPlayer(state);
  if (t.phase !== "resolve") return fail("play a card first");
  // Still in hand (not played, discarded or trashed), plus the card's +nPT.
  // In no hurry (Terrapins): each card kept counts as two.
  const slow = p.family === "terrapins" && !t.forage ? p.hand.length : 0;
  const kept = p.hand.length + (t.pool.pearlTrack || 0) + slow;
  if (slow) countTrait(p);
  p.discard.push(...p.play);
  p.play = [];
  drawTo(state, p, p.handSize + (t.pool.extraDraw || 0));
  // Pearls are earned at the end of the turn, so not spendable until the next (docs/core-loop.md).
  if (state.config.pearls) {
    if (t.forage) { /* foraging: no pearl progress */ }
    else if (state.config.pearlEarning === "track") advancePearlTrack(state, p, kept);
    else if (t.played && !t.discards.length && (p.pearls || 0) < pearlCapOf(state, p)) {
      p.pearls = (p.pearls || 0) + 1;
      log(state, `${p.name} kept their cards: a pearl (${p.pearls}).`);
    }
    // A card's +nP: after the track, up to the cap.
    const got = Math.min(t.pool.pearl || 0, Math.max(0, pearlCapOf(state, p) - (p.pearls || 0)));
    if (got > 0) {
      p.pearls = (p.pearls || 0) + got;
      log(state, `${p.name} takes ${got === 1 ? "a pearl" : `${got} pearls`} from ${displayName(def(state, t.played))} (${p.pearls}).`);
    }
  }
  if (!state.quiet) state.history.push({
    round: state.round, player: state.current, card: t.played ? state.cards[t.played] : null,
    discards: t.discards.length, actions: t.actions, unused: Object.fromEntries(
      Object.entries(t.pool).filter(([k, v]) => v > 0 && ["dig", "build", "buy"].includes(k))),
  });
  state.turnNumber++;
  const dials = dialsOn(state) && !!state.order;
  if (dials) state.current = state.order[++state.orderAt] ?? 0;
  else state.current = (state.current + 1) % state.players.length;
  if (dials ? state.orderAt >= state.order.length : state.current === 0) {
    endRound(state);
    if (state.over) {
      state.turn = { phase: "over", pool: {}, actions: [], discards: [] };
      log(state, "Game over.");
      return OK;
    }
    state.round++;
    if (state.config.incomeMode === "round") for (const pl of state.players) gain(pl, pl.income);
    if (dials) state.lead = (state.lead + 1) % state.players.length;
    beginRound(state);
    return OK;
  }
  startTurn(state);
  return OK;
}

/** The marketClock rule: "unbought", "always" or "off" (true/false from older setups). */
export const clockMode = (cfg) => (cfg.marketClock === true ? "always" : !cfg.marketClock ? "off" : String(cfg.marketClock));

/** The end of a round: the market clock, then the end triggers. As Game.end_round in sim/rules.py. */
function endRound(state) {
  const cfg = state.config, m = state.market;
  const clock = clockMode(cfg);
  if (clock !== "off") {
    for (const [disp, where] of [[m.display, "coastal"], [m.inlandDisplay, "inland"]]) {
      if (!disp.length || (clock === "unbought" && m.bought[where])) continue;
      const uid = disp.shift();     // the oldest card leaves the game
      turnUpMark(state, uid, null);
      m.gone.push(uid);
      log(state, `Market clock: ${displayName(def(state, uid))} leaves the ${where} display.`);
    }
    restock(state);
  }
  m.bought = { coastal: false, inland: false };
  checkTides(state);
  const trigger = (reason, msg) => {
    if (state.endTriggered) return;
    state.endTriggered = true; state.endReason = reason;
    log(state, `${msg} The game ends with this round.`);
  };
  if (cfg.endOnMarket && marketExhausted(state)) trigger("market", "The market decks have run out.");
  if (cfg.endOnKeys && keysConnected(state)) trigger("keys", "Every key tile is on the network.");
  if (state.endTriggered || state.round >= cfg.rounds) {
    state.over = true;
    state.endReason ||= "cap";
  }
}

// --------------------------------------------------------------------------- //
// Crossings (alternative rules): a canal route from open water to a hub.
// --------------------------------------------------------------------------- //

function checkCrossings(state) {
  const done = new Set(state.crossings.map((c) => c.hub));
  // Shortest chain of canals from the sea, walking corner to corner.
  const byCorner = {};
  for (const ek of Object.keys(state.dug)) for (const c of edgeCorners(ek)) (byCorner[c] ||= []).push(ek);
  const prevEdge = {};
  const mouths = new Set(harbourMouths(state));
  const queue = Object.keys(state.dug).filter((ek) => edgeCorners(ek).some((c) => mouths.has(c)));
  queue.forEach((ek) => (prevEdge[ek] = null));
  while (queue.length) {
    const ek = queue.shift();
    for (const c of edgeCorners(ek)) for (const n of byCorner[c] || []) if (prevEdge[n] === undefined) { prevEdge[n] = ek; queue.push(n); }
  }
  // The first edge reached that borders each hex, in BFS order.
  const prev = {};
  for (const ek of Object.keys(prevEdge)) {
    const e = state.board.edges[ek];
    for (const hk of [e.a, e.b]) if (prev[hk] === undefined) prev[hk] = ek;
  }
  for (const hub of state.hubs) {
    if (done.has(hub) || prev[hub] === undefined) continue;
    const edges = [];
    for (let ek = prev[hub]; ek; ek = prevEdge[ek]) edges.push(ek);
    state.crossings.push({ hub, edges, round: state.round });
    log(state, `Crossing completed to ${hub} (${edges.length} segments)!`);
    if (state.config.endOnCrossing && !state.endTriggered) {
      state.endTriggered = true;
      state.endReason = "crossing";
      log(state, "End triggered: the game ends after this round.");
    }
  }
}

// --------------------------------------------------------------------------- //
// Scoring — the four-way cycle (docs/scoring.md). Yellow has no lane.
// --------------------------------------------------------------------------- //

/** A card's weight toward its colour's multiplier, by deck (rule cardWeights); unlisted decks: 1. */
export function cardWeights(state) {
  const w = {};
  for (const part of String(state.config.cardWeights ?? "").split(",")) {
    const [k, v] = part.split("=");
    if (v !== undefined) w[k.trim().toLowerCase()] = Number(v);
  }
  // A card that lives a day (ability "oneday") counts for nothing, played or not.
  return (d) => (d.abilities?.includes("oneday") ? 0 : w[String(d.deck).toLowerCase()] ?? w[deckFamily(d.deck)] ?? 1);
}

/** What keeping a card is worth to a computer player, near its price; half for one that is played only once. */
export const keepWorth = (d) => (d.abilities?.includes("oneday") ? 0.5 : 1) * ((d.cost || 0) + 2 * (d.pearls || 0));

export function ownedCards(p) { return [...p.draw, ...p.hand, ...p.discard, ...p.play]; }

/** Reach: opened hexes touched by this player's own segments. */
/** Opened hexes bordered by your own navigable (linked) canals. */
export function reach(state, pi, net = networkHexes(state), link = linkedNetwork(state)) {
  const touched = new Set();
  for (const [ek, o] of Object.entries(state.dug)) {
    if (o !== pi || !link.edges.has(ek)) continue;
    const e = state.board.edges[ek];
    touched.add(e.a); touched.add(e.b);
  }
  return [...touched].filter((hk) => isOpened(state, hk, net)).length;
}

/** Reach in points: each opened hex your linked canals touch, at its band's value (hexReach). */
export function reachPoints(state, pi, net = networkHexes(state), link = linkedNetwork(state)) {
  const touched = new Set();
  for (const [ek, o] of Object.entries(state.dug)) {
    if (o !== pi || !link.edges.has(ek)) continue;
    const e = state.board.edges[ek];
    touched.add(e.a); touched.add(e.b);
  }
  let pts = 0;
  for (const hk of touched) if (isOpened(state, hk, net)) pts += hexReach(state, hk);
  return pts;
}

/** The multiplierSteps rule as [[count, multiplier], ...] by count, or null. */
export function multiplierSteps(cfg) {
  const key = String(cfg.multiplierSteps || "");
  if (!key) return null;
  if (STEPS_CACHE.has(key)) return STEPS_CACHE.get(key);
  const steps = key.split(",").map((x) => x.split(":").map(Number)).filter(([a, m]) => Number.isFinite(a) && Number.isFinite(m)).sort((a, b) => a[0] - b[0]);
  STEPS_CACHE.set(key, steps.length ? steps : null);
  return STEPS_CACHE.get(key);
}
const STEPS_CACHE = new Map();

/** A colour's multiplier from its weighted count: by steps, else the count (up to multiplierCap). */
export function multiplier(cfg, count) {
  const steps = multiplierSteps(cfg);
  if (!steps) return cfg.multiplierCap > 0 ? Math.min(cfg.multiplierCap, count) : count;
  let m = steps[0][0] <= count ? steps[0][1] : 0;
  for (const [at, v] of steps) if (count >= at) m = v;
  return m;
}

/**
 * The same, smoothed for an expected (fractional) count: straight lines between
 * the steps, so a bot sees each card bring the next step nearer.
 */
export function smoothMultiplier(cfg, x) {
  const steps = multiplierSteps(cfg);
  if (!steps) return cfg.multiplierCap > 0 ? Math.min(cfg.multiplierCap, x) : x;
  if (x <= steps[0][0]) return steps[0][1];
  for (let i = 1; i < steps.length; i++) {
    const [a0, m0] = steps[i - 1], [a1, m1] = steps[i];
    if (x < a1) return m0 + ((x - a0) / (a1 - a0)) * (m1 - m0);
  }
  return steps[steps.length - 1][1];
}

/** The next step up for a colour: { at, m } (count needed, multiplier then), or null. */
export function nextStep(cfg, count) {
  const steps = multiplierSteps(cfg);
  const n = steps?.find(([at]) => at > count);
  return n ? { at: n[0], m: n[1] } : null;
}

/** Reach from capstones: Navigator (highland and marsh hexes 1 more), Pearl diver (pearls held, up to 4). */
function capReach(state, pi, caps) {
  let n = 0;
  if (caps.includes("Pearls")) n += Math.min(4, state.players[pi].pearls || 0);
  if (caps.includes("Channels")) {
    const link = linkedNetwork(state), net = networkHexes(state, link), touched = new Set();
    for (const [ek, o] of Object.entries(state.dug)) {
      if (o !== pi || !link.edges.has(ek)) continue;
      const e = state.board.edges[ek]; touched.add(e.a); touched.add(e.b);
    }
    for (const hk of touched) {
      const h = state.board.hexes[hk];
      if (isOpened(state, hk, net) && (h.band === "highland" || h.feature === "marsh")) n++;
    }
  }
  return n;
}

/** Renown a card's Tells line is worth to its owner now (docs/species-and-cards.md 14). */
export function tellsWorth(state, pi, d) {
  if (!d.tells) return 0;
  const p = state.players[pi], { n, per, max } = d.tells;
  let k = 0;
  if (per === "find") k = Object.values(state.claimed).filter((i) => i === pi).length;
  else if (per === "starter") {
    // Everyone begins with the same starting cards; those no longer owned were sent home.
    const all = Object.values(state.cards).filter((id) => state.defs[id]?.deck === "starting").length / state.players.length;
    k = Math.max(0, all - ownedCards(p).filter((u) => def(state, u).deck === "starting").length);
  } else k = ownedCards(p).filter((u) => def(state, u).kind === per).length;
  return Math.min(max, n * k);
}

export function score(state, pi) {
  const p = state.players[pi];
  const cfg = state.config;
  const counts = Object.fromEntries(Object.keys(ROLES).map((r) => [r, 0]));
  let deckScore = 0;
  const weight = cardWeights(state);
  const told = [];     // cards with a tale to tell, and what it is worth
  const either = [];   // cards of two colours: each goes under the one that serves best
  for (const uid of ownedCards(p)) {
    const d = def(state, uid), colours = d.also ? [d.role, ...d.also].filter((r) => r !== "earn") : null;
    if (colours?.length > 1) either.push({ uid, colours, w: weight(d) });
    else counts[colours?.[0] || d.role] += weight(d);   // yellow has no current: an Earn card's other colour is always the better
    deckScore += d.vp;
    if (d.tells) { const n = tellsWorth(state, pi, d); deckScore += n; told.push({ uid, n }); }
  }
  const caps = state.capstones ? capstonesOf(state, pi) : [];
  if (caps.includes("Barges")) counts.buy += 2;
  if (caps.includes("Market")) counts.build += 2;
  const m = (r) => multiplier(cfg, counts[r]);

  let buildingScore = (caps.includes("Works") ? 4 : 0) + (p.renown || 0) * (cfg.renownPerLoad || 0);
  for (const [hk, list] of Object.entries(state.buildings)) {
    for (const b of list) if (b.p === pi) buildingScore += buildingVP(state, hk, b);
  }
  const network = cfg.networkScore === "crossings"
    ? { score: "Crossings", s: state.crossings.reduce((a, c) => a + c.edges.filter((ek) => state.dug[ek] === pi).length, 0) }
    : { score: "Reach", s: reachPoints(state, pi) + capReach(state, pi, caps) };

  const placed = either.length ? placeEither(cfg, either, counts, { dig: buildingScore, build: deckScore, buy: network.s, special: p.keys * cfg.vpPerKey }) : null;
  const lanes = [
    { mult: "dig", m: m("dig"), score: "Buildings", s: buildingScore },
    { mult: "build", m: m("build"), score: "Deck VP", s: deckScore },
    { mult: "buy", m: m("buy"), ...network },
    { mult: "special", m: m("special"), score: "Keys", s: p.keys * cfg.vpPerKey },
  ].map((l) => ({ ...l, total: l.m * l.s }));
  // Treasurer: two more cards of the colour that gains most, not Dig.
  if (caps.includes("Stores") && ownedCards(p).filter((u) => def(state, u).role === "earn").length >= 2) {
    let best = null, gainBest = 0;
    for (const l of lanes) {
      if (l.mult === "dig") continue;
      const g = multiplier(cfg, counts[l.mult] + 2) * l.s - l.total;
      if (g > gainBest || !best) { best = l; gainBest = g; }
    }
    counts[best.mult] += 2; best.m = multiplier(cfg, counts[best.mult]); best.total = best.m * best.s; best.treasurer = true;
  }
  return { counts, lanes, total: lanes.reduce((a, l) => a + l.total, 0), money: p.money, ...(placed ? { placed } : {}), ...(told.length ? { told } : {}) };
}

/**
 * Put each card of two colours under the colour that makes the most points,
 * adding to `counts`: every way of placing them, up to a dozen thousand (a
 * hoard of them is placed one at a time). Ties go to the first colour that
 * brings the next step nearer. Returns [{ uid, as }].
 */
function placeEither(cfg, cards, counts, worth) {
  const total = () => { let t = 0; for (const r in worth) t += multiplier(cfg, counts[r]) * worth[r] + 0.001 * smoothMultiplier(cfg, counts[r]) * worth[r]; return t; };
  const as = Array(cards.length).fill(null);
  let best = null, bestT = -Infinity;
  const go = (k, to) => {
    if (k === to) { const t = total(); if (t > bestT) { bestT = t; best = as.slice(); } return; }
    for (const c of cards[k].colours) { as[k] = c; counts[c] += cards[k].w; go(k + 1, to); counts[c] -= cards[k].w; }
  };
  if (cards.reduce((a, c) => a * c.colours.length, 1) <= 12000) go(0, cards.length);
  else for (let k = 0; k < cards.length; k++) { best = null; bestT = -Infinity; go(k, k + 1); as[k] = best[k]; counts[as[k]] += cards[k].w; if (k + 1 === cards.length) for (let q = 0; q <= k; q++) counts[as[q]] -= cards[q].w; }
  cards.forEach((c, k) => { counts[best[k]] += c.w; });
  return cards.map((c, k) => ({ uid: c.uid, as: best[k] }));
}

export function ranking(state) {
  return state.players
    .map((p, i) => ({ i, name: p.name, ...score(state, i) }))
    .sort((a, b) => b.total - a.total || b.money - a.money);
}

/** Card-definition problems (unrecognised notation etc.), for the setup screen. */
export function defErrors(cardRows) {
  return cardRows.filter((r) => r.id).map(cardDef).filter((d) => d.errors.length)
    .map((d) => `${d.id}: ${d.errors.join("; ")}`);
}
