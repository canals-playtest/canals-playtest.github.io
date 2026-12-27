// Turns card text ("Dig 1. -1DC", boost "D" + "-1BC/D") into structured effects.
// Codes follow cards/notation.csv. Anything unrecognised is reported, not guessed.

export const ROLES = {
  dig: { colour: "brown", glyph: "▼", label: "Dig" },
  build: { colour: "green", glyph: "■", label: "Build" },
  buy: { colour: "blue", glyph: "●", label: "Buy" },
  earn: { colour: "yellow", glyph: "◆", label: "Earn" },
  special: { colour: "purple", glyph: "★", label: "Special" },
};

// "Earn 1" means "collect income once" (docs/economy.md), the same grammar as "Dig 1".
const ACTION_WORDS = { dig: "dig", build: "build", buy: "buy", earn: "earn", mark: "mark", follow: "follow" };
/** The four kinds of animal (docs/species-and-cards.md 3.2): how a card behaves, beside its colour. */
export const KINDS = {
  flock: { label: "Flock", habit: "They go together" },
  warren: { label: "Warren", habit: "They store and share" },
  swarm: { label: "Swarm", habit: "They are many" },
  herd: { label: "Herd", habit: "They work alone" },
};

const ROLE_LETTER = { D: "dig", B: "build", C: "buy", E: "earn", S: "special" };

// code suffix -> effect kind
// P: a pearl, taken at the end of the turn; PT: spaces on the pearl track, as if
// that many more cards were kept (docs/core-loop.md). N: cards drawn at once. L: a lodge
// seat opened (its building goes back to the box). MK: a mark laid on a market card.
// "Follow 1": do the first line of an animal in the market, then send it home.
const PLUS = { M: "money", I: "income", H: "extraDraw", S: "handSize", C: "buy", D: "dig", B: "build", K: "keys", E: "earn", P: "pearl", PT: "pearlTrack", N: "drawNow", L: "seat", MK: "mark" };
const MINUS = { CC: "buyDiscount", DC: "digDiscount", BC: "buildDiscount" };
const TRASH = { T: "trashAny", TH: "trashHand", TD: "trashDiscard" };

function tokens(text) {
  return (text || "")
    .split(/\s+/)
    .map((t) => t.replace(/^[([]+/, "").replace(/[.,:;)\]]+$/, ""))
    .filter(Boolean);
}

/** Parse an effect string into [{kind, n, perDiscard}], collecting errors. */
export function parseEffects(text, errors = []) {
  const out = [];
  const toks = tokens(text);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const word = ACTION_WORDS[t.toLowerCase()];
    if (word && /^\d+$/.test(toks[i + 1] || "")) {
      out.push({ kind: word, n: Number(toks[++i]), perDiscard: false });
      continue;
    }
    let m = t.match(/^([+-])(\d+)([A-Z]+)(\/D)?$/);
    if (m) {
      const kind = (m[1] === "+" ? PLUS : MINUS)[m[3]];
      if (kind) { out.push({ kind, n: Number(m[2]), perDiscard: !!m[4] }); continue; }
    }
    // "Gift/Swarm5": a Swarm card costing 5 or less comes free from the market.
    m = t.match(/^Gift\/([A-Z][a-z]+)(\d+)$/);
    if (m && KINDS[m[1].toLowerCase()]) { out.push({ kind: "gift", n: 1, perDiscard: false, gift: m[1].toLowerCase(), max: Number(m[2]) }); continue; }
    // "+1B/Swarm": for each Swarm card discarded. "+1C/2Flock": for every two Flock cards.
    m = t.match(/^([+-])(\d+)([A-Z]+)\/(\d*)([A-Z][a-z]+)$/);
    if (m && KINDS[m[5].toLowerCase()]) {
      const kind = (m[1] === "+" ? PLUS : MINUS)[m[3]];
      if (kind) { out.push({ kind, n: Number(m[2]), perDiscard: false, of: m[5].toLowerCase(), per: Number(m[4]) || 1 }); continue; }
    }
    m = t.match(/^(\d+)(T|TH|TD)(\/D)?$/);
    if (m) { out.push({ kind: TRASH[m[2]], n: Number(m[1]), perDiscard: !!m[3] }); continue; }
    errors.push(`unrecognised '${t}' in "${text}"`);
  }
  return out;
}

/**
 * Abilities: what a card does that no code says (the `ability` column).
 * They hold for the turn the card is played.
 */
export const ABILITIES = {
  oneday: "Leaves the game once played, and counts for no current at the end",
  surefoot: "Hills and crags cost it no more than plain ground",
  ownwood: "The wood its builds need is free and needs no source",
  tohand: "The card it buys comes to your hand",
  fleeting: "Then it leaves the game: it is never in your deck",
  alone: "Works alone: the rest of your hand is discarded, and lends nothing",
  elder: "Grows with each tide, and never leaves your deck",
};

/**
 * What a card tells at the end: "1/Flock:8" is 1 renown for each Flock card you
 * own, 8 at most. Starter: each starting card you sent home; Find: each discovery taken.
 */
export function parseTells(text, errors = []) {
  const t = (text || "").trim();
  if (!t) return null;
  const m = t.match(/^(\d+)\/([A-Z][a-z]+):(\d+)$/), per = m?.[2].toLowerCase();
  if (m && (KINDS[per] || per === "starter" || per === "find")) return { n: Number(m[1]), per, max: Number(m[3]) };
  errors.push(`unrecognised tells '${t}'`);
  return null;
}

/**
 * Boost cost: "" = no boost, "D2" = discard exactly 2, "D" = scalar (any number),
 * "XD" = discard one card of that colour (XD dig, XB build, XC buy, XE earn, XS special),
 * "XFlock" = discard one card of that kind (docs/species-and-cards.md 6),
 * "P2" = not a boost: name up to two other cards in hand and play them together
 * (their base lines only); the rest of the hand is discarded.
 * "F2" = paid from the fair, not the hand: once played, send up to two animals
 * home from the market, and the boost comes for each.
 */
export function parseBoostCost(text, errors = []) {
  const t = (text || "").trim();
  if (!t) return { kind: "none", n: 0 };
  if (t === "D") return { kind: "scalar", n: 0 };
  const m = t.match(/^D(\d+)$/);
  if (m) return { kind: "threshold", n: Number(m[1]) };
  const x = t.match(/^X([DBCES])$/);
  if (x) return { kind: "colour", n: 1, role: ROLE_LETTER[x[1]] };
  const k = t.match(/^X([A-Z][a-z]+)$/);
  if (k && KINDS[k[1].toLowerCase()]) return { kind: "friend", n: 1, of: k[1].toLowerCase() };
  const p = t.match(/^P(\d+)$/);
  if (p) return { kind: "pair", n: Number(p[1]) };
  const f = t.match(/^F(\d+)$/);
  if (f) return { kind: "fair", n: Number(f[1]) };
  errors.push(`unrecognised boost cost '${t}'`);
  return { kind: "none", n: 0 };
}

/** Build a card definition from a CSV row. */
export function cardDef(row) {
  const errors = [];
  const role = (row.role || "").toLowerCase();
  if (!ROLES[role]) errors.push(`unknown role '${row.role}'`);
  const def = {
    id: row.id,
    deck: (row.deck || "").toLowerCase(),
    name: row.name || "",
    role: ROLES[role] ? role : "special",
    baseText: row.base || "",
    boostCostText: row.boost_cost || "",
    boostText: row.boost || "",
    cost: Number(row.cost) || 0,
    vp: Number(row.vp) || 0,
    copies: row.copies === "" || row.copies == null ? 1 : Number(row.copies) || 0,
    flavour: row.flavour || "",
    // Land animals may dig away from the sea-linked network: "coastal",
    // "inland" or "any". Blank: the card only extends the network.
    digAnywhere: (row.dig_anywhere || "").trim().toLowerCase(),
  };
  // Only cards that have one carry the field, so older card lists read as before.
  const abilities = (row.ability || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (abilities.length) def.abilities = abilities;
  for (const a of abilities) if (!ABILITIES[a]) errors.push(`unknown ability '${a}'`);
  // Other colours it may count as (a card of two colours), and a price in pearls on top of the shells.
  const also = (row.also || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (also.length) def.also = also;
  for (const a of also) if (!ROLES[a] || a === role) errors.push(`'${a}' is no second colour for a ${role} card`);
  if (Number(row.pearls) > 0) def.pearls = Number(row.pearls);
  // Its kind, and what it lends when it is discarded to boost another card.
  const kind = (row.kind || "").trim().toLowerCase();
  if (kind) def.kind = kind;
  if (kind && !KINDS[kind]) errors.push(`unknown kind '${row.kind}'`);
  // What it does the moment it is hired, and what it tells at the end.
  if ((row.arrives || "").trim()) { def.arrivesText = row.arrives.trim(); def.arrives = parseEffects(def.arrivesText, errors); }
  const tells = parseTells(row.tells, errors);
  if (tells) { def.tells = tells; def.tellsText = row.tells.trim(); }
  if ((row.lends || "").trim()) { def.lendsText = row.lends.trim(); def.lends = parseEffects(def.lendsText, errors); }
  if (!["", "coastal", "inland", "any"].includes(def.digAnywhere)) {
    errors.push(`dig_anywhere '${row.dig_anywhere}' must be coastal, inland, any or blank`);
  }
  def.base = parseEffects(def.baseText, errors);
  def.boostCost = parseBoostCost(def.boostCostText, errors);
  def.boost = parseEffects(def.boostText, errors);
  def.errors = errors;
  return def;
}

/** How many times the boost fires for a given number of discards (0 = inactive). */
export function boostMultiplier(def, discards) {
  const bc = def.boostCost;
  if (["threshold", "colour", "friend"].includes(bc.kind)) return discards === bc.n ? 1 : 0;
  if (bc.kind === "scalar") return discards;
  return 0;
}

/** Whether a card is of this colour: a card of two colours is either. */
export const hasColour = (d, role) => d.role === role || !!d.also?.includes(role);

/** Whether these discards (card defs) legally pay the card's boost. */
export function legalDiscards(def, discardDefs) {
  const n = discardDefs.length;
  if (n === 0) return true;
  const bc = def.boostCost;
  if (bc.kind === "threshold") return n === bc.n;
  if (bc.kind === "colour") return n === 1 && hasColour(discardDefs[0], bc.role);
  if (bc.kind === "friend") return n === 1 && discardDefs[0].kind === bc.of;
  if (bc.kind === "pair") return n <= bc.n && discardDefs.every((x) => x.boostCost.kind !== "pair");
  return bc.kind === "scalar";
}

/** Count-only check, for callers that don't know which cards (colour boosts need one card). */
export function legalDiscardCount(def, discards) {
  if (discards === 0) return true;
  const bc = def.boostCost;
  if (["threshold", "colour", "friend"].includes(bc.kind)) return discards === bc.n;
  if (bc.kind === "pair") return discards <= bc.n;
  return bc.kind === "scalar";
}

/** A card with no choice of discards: it plays two others, or sends the whole hand away. The dial stays at 0. */
export const noDiscards = (d) => d.boostCost.kind === "pair" || !!d.abilities?.includes("alone");

/** What cards discarded to pay a boost lend it, added up (docs/species-and-cards.md 13). */
export function lent(discardDefs) {
  const total = {};
  for (const d of discardDefs) for (const e of d.lends || []) total[e.kind] = (total[e.kind] || 0) + e.n;
  return total;
}

/**
 * Total effects of playing a card with `discards` cards discarded. Boosts that
 * count a kind need the cards themselves (`discardDefs`).
 */
export function resolveEffects(def, discards, discardDefs = null) {
  const total = {};
  const add = (k, n) => { total[k] = (total[k] || 0) + n; };
  // As sim/rules.py: a /D code scales by discards wherever it appears.
  for (const e of def.base) add(e.kind, e.perDiscard ? e.n * discards : e.n);
  const mult = boostMultiplier(def, discards);
  if (mult > 0) {
    for (const e of def.boost) {
      if (e.of) {
        const n = e.n * Math.floor((discardDefs || []).filter((x) => x.kind === e.of).length / e.per);
        if (n) add(e.kind, n);
        continue;
      }
      // A threshold boost fires once. A scalar boost multiplies its /D codes;
      // codes without /D on a scalar boost fire once if anything was discarded.
      add(e.kind, e.perDiscard ? e.n * discards : e.n);
    }
  }
  return total;
}

export function displayName(def) {
  return def.name || ROLES[def.role].label;
}
