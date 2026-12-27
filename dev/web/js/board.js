// SVG rendering of the hex board. Pointy-top axial layout, matching tools/build_board.py.
import * as E from "./engine.js";
import { TERRAIN_PATTERN, hasSymbol } from "./sprites.js";
import { placeName, harbourName, rename, codeWords } from "./words.js";
import { parseEffects } from "./notation.js";

/** A map token's effect as a number and an icon ("+2M" -> "+2" and a coin), for the board. */
const BADGE_ICON = { money: "i-coin", income: "i-income", dig: "i-dig", build: "i-build", buy: "i-buy", pearl: "i-pearl", trashAny: "i-trash", keys: "i-key", handSize: "i-hand", extraDraw: "i-deck" };
function badge(code, x, y, size, parent) {
  const fx = parseEffects(code)[0];
  const id = fx && BADGE_ICON[fx.kind];
  const t = el("text", { x: id ? x - size * 0.32 : x, y: y + size * 0.18, class: "bonus" }, parent);
  t.textContent = id ? `${fx.n}` : code;
  if (id) sprite(id, x + size * 0.28, y, size * 0.62, parent, { class: "badge-icon" });
}

// What the last drawing of this game showed, so new canals, buildings and
// opened hexes can be drawn arriving (docs/state-of-play.md 5.3).
let seen = null;
/** Dash patterns for each seat's canal banks: a mark besides colour. */
const BANK_DASH = ["", "7 2.5", "2.5 2.5", "8 2 2 2", "4 4"];

const S = 30; // circumradius in SVG units
const SQ3 = Math.sqrt(3);
const NS = "http://www.w3.org/2000/svg";

const centre = (h) => [S * SQ3 * (h.q + h.r / 2), S * 1.5 * h.r];

function el(tag, attrs = {}, parent) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (parent) parent.appendChild(n);
  return n;
}

/** A sprite from the sheet (sprites.js), centred on x, y. */
function sprite(id, x, y, size, parent, attrs = {}) {
  return el("use", { href: `#${id}`, x: x - size / 2, y: y - size / 2, width: size, height: size, ...attrs }, parent);
}

const NEIGHBOURS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];

function corners(cx, cy) {
  return Array.from({ length: 6 }, (_, i) => {
    const a = ((-30 + 60 * i) * Math.PI) / 180;
    return [cx + S * Math.cos(a), cy + S * Math.sin(a)];
  });
}

/** Endpoints of the border shared by hexes a and b. */
function edgeLine(a, b) {
  const [ax, ay] = centre(a), [bx, by] = centre(b);
  const th = Math.atan2(by - ay, bx - ax);
  return [-1, 1].map((s) => {
    const t = th + (s * Math.PI) / 6;
    return [ax + S * Math.cos(t), ay + S * Math.sin(t)];
  });
}

/**
 * Render the board into `svg`. `handlers` = { onDig(ek), onBuild(hk), buildType }.
 * Dig/build targets are highlighted only when the current turn can take them.
 */
export function renderBoard(svg, state, handlers) {
  svg.replaceChildren();
  const { hexes, terrain, edges } = state.board;
  const all = Object.values(hexes);
  const pts = all.map(centre);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const pad = S + 4;
  const minX = Math.min(...xs) - pad, minY = Math.min(...ys) - pad;
  svg.setAttribute("viewBox", `${minX} ${minY} ${Math.max(...xs) + pad - minX} ${Math.max(...ys) + pad - minY}`);

  const pool = state.turn?.pool || {};
  // Targets only for the device whose turn it is (handlers.interactive: false elsewhere).
  const live = handlers.interactive !== false && !!handlers.onDig;
  const canDigAny = live && state.turn?.phase === "resolve" && pool.dig > 0;
  const canBuildAny = live && state.turn?.phase === "resolve" && pool.build > 0;
  const crossingEdges = new Set(state.crossings.flatMap((c) => c.edges));
  const showHubs = state.config.networkScore === "crossings" || state.config.endOnCrossing;
  const link = E.linkedNetwork(state);
  const net = E.networkHexes(state, link);
  const mats = state.config.materials;
  const haul = mats ? E.hauls(state, link) : undefined;
  const CAMP = { clay: "clay pit", wood: "logging camp", stone: "quarry" };

  // Animate only what changed since the last drawing of this same game.
  const gameId = `${state.config.seed}|${state.players.map((p) => p.name).join(",")}`;
  const fresh = !handlers.still && seen?.game === gameId;
  const now = { game: gameId, dug: new Set(), built: new Set(), opened: new Set() };
  const gHex = el("g", {}, svg), gShore = el("g", { class: "shore" }, svg), gEdge = el("g", {}, svg), gTop = el("g", {}, svg);

  // The coastline: an inked line wherever land meets water or the edge of the map.
  for (const h of all) {
    if (terrain[h.terrain].water) continue;
    for (const [dq, dr] of NEIGHBOURS) {
      const n = hexes[`${h.q + dq},${h.r + dr}`];
      if (n && !terrain[n.terrain].water) continue;
      const [[x1, y1], [x2, y2]] = edgeLine(h, { q: h.q + dq, r: h.r + dr });
      el("line", { x1, y1, x2, y2, class: n ? "coastline" : "map-edge" }, gShore);
    }
  }

  for (const h of all) {
    const [cx, cy] = centre(h);
    const t = terrain[h.terrain];
    const poly = el("polygon", {
      points: corners(cx, cy).map((p) => p.join(",")).join(" "),
      fill: TERRAIN_PATTERN[h.terrain] ? `url(#${TERRAIN_PATTERN[h.terrain]})` : t.fill,
      class: "hex" + (t.water ? " water" : ""), "data-hex": h.key,
    }, gHex);
    const title = [`${h.harbour ? harbourName(state, h.key) : placeName(state, h.key)} · ${t.name}`];
    if (!t.water) title.push(`dig ${t.digCost} · build ${t.buildCost}`);
    const owner = (state.harbours || []).indexOf(h.key);
    if (h.harbour) title.push(owner >= 0
      ? `${state.players[owner].name}'s harbour: ${state.players[owner].name}'s starting dig cards start here or from their own canals; bought dig cards may join anyone's`
      : state.harbours?.length ? "harbour (nobody's): only bought dig cards start here" : "harbour: canals may enter the land only here");
    if (h.shore) title.push("shore: beside the sea, so it never counts as open water");
    if (h.feature === "hills") title.push("hills: +1 to dig its borders; a building here scores +1 VP");
    if (h.feature === "marsh") title.push("marsh: 1 cheaper to dig, no building site, +1 open water when opened");
    if (state.tokens?.[h.key]) title.push(`token site: ${state.tokens[h.key].name} (${codeWords(state.tokens[h.key].code)}) for the first building`);
    if (h.band && !t.water) title.push(`${h.band}: ${E.hexReach(state, h.key)} open water if opened`);
    if (t.wall) title.push("crag: no site, and no canal between two crags");
    if (t.water && h.band) title.push("lake: once a linked canal reaches one of its corners, all its corners are linked");
    if (h.band === "highland" && state.config.highlandNeedsBought) title.push("highland: only bought dig cards dig here");
    if (E.inlandClosed(state) && E.isInland(state, h.key)) title.push("closed until the inland milestone: canals may run along its border with the coast, but none with inland on both sides, and nothing is built here");
    if (E.isOpened(state, h.key, net)) title.push("opened: counts as open water for every player whose canal touches it");
    if (h.bonus) title.push(state.claimed[h.key] !== undefined
      ? `discovery (${codeWords(h.bonus)}): taken by ${state.players[state.claimed[h.key]].name}`
      : `discovery (${codeWords(h.bonus)}): the dig that opens this hex takes it`);
    if (!t.water && !(h.slots > 0)) title.push("no building site");
    const tolls = state.config.hauling === "tolls";
    if (mats && tolls && h.shore) title.push("shore: clay comes from here, free; you pay only the tolls");
    if (mats && !tolls && h.harbour) title.push("port: imported cubes come ashore here, then 1 per canal edge to haul");
    if (mats && tolls && h.material && h.material !== "clay") {
      const owner = E.extractorOwner(state, h.key), built = (state.buildings[h.key] || []).length > 0;
      title.push(owner !== undefined
        ? `${state.players[owner].name}'s ${CAMP[h.material]}: ${h.material} for anyone, never running out, ${state.config.extractionFee + (E.wearAt ? E.wearAt(state, state.wear?.[h.key] || 0) : 0)} the next load to its owner${state.config.wearStep > 0 ? ` (${state.wear?.[h.key] || 0} loads taken; the first ${state.config.wearFree} at ${state.config.extractionFee}, then 1 more each)` : ""}`
        : built ? `${E.TERRAIN_WORD[h.material]}, built over: no ${h.material} here`
        : `${E.TERRAIN_WORD[h.material]}: build a ${CAMP[h.material]} here for a ${h.material} source that never runs out`);
    } else if (mats && !tolls && h.material) {
      const owner = E.extractorOwner(state, h.key), left = state.cubes[h.key] || 0;
      const built = (state.buildings[h.key] || []).length > 0;
      const typed = state.buildingTypes.length > 1, word = E.TERRAIN_WORD[h.material];
      title.push(owner !== undefined
        ? `${state.players[owner].name}'s ${CAMP[h.material]}: ${left} ${h.material} left, ${state.config.extractionFee} a cube to its owner (free to them), plus 1 per canal edge`
        : built ? `${word}, used up: the building here supplies no ${h.material}`
        : `${word}: ${typed ? `build a ${CAMP[h.material]} here to put` : `a building here becomes a ${CAMP[h.material]}, putting`} ${h.material} cubes on the hex, sold at ${state.config.extractionFee} each to its owner`);
    }
    if (h.isKey) title.push(`spring village: building here makes a friendship${state.config.keysPerHighland > 1 && h.band === "highland" ? ` (${state.config.keysPerHighland} in the highland)` : ""}${state.config.villageSlots > 1 ? `; up to ${state.config.villageSlots} players may each build one` : ""}`);
    if (showHubs && state.hubs.includes(h.key)) title.push("hub: a canal route from water to here completes a crossing");

    if (canBuildAny && E.canBuild(state, h.key, handlers.buildType, undefined, handlers.buildSlot || undefined).ok) {
      poly.classList.add("target");
      const price = E.buildPrice(state, h.key, handlers.buildType, state.current, haul);
      const shell = E.oldShell(state, h.key);   // Hermit crabs
      title.push(`click to build for ${price.total}${price.picks.length ? ` (${price.picks.map((x) => E.cubeNote(state, x)).join("; ")})` : ""}`);
      poly.dataset.info = [`Build a ${rename(state.buildingTypes.find((b) => b.id === handlers.buildType)?.name || "building")} in ${placeName(state, h.key)}: ${price.total} money`,
        ...price.picks.map((x) => E.cubeNote(state, x)), h.isKey ? "a spring village: a friendship" : null,
        shell ? `Your ${rename(E.btype(state, shell.type).name)} comes off to make room, for ${E.OLD_SHELL} money` : null].filter(Boolean).join("\n");
      poly.addEventListener("click", () => handlers.onBuild(h.key));
    }
    el("title", {}, poly).textContent = title.join("\n");

    if (E.isOpened(state, h.key, net)) { poly.classList.add("opened"); if (fresh && !seen.opened.has(h.key)) poly.classList.add("ripple"); now.opened.add(h.key); }
    if (E.inlandClosed(state) && E.isInland(state, h.key)) poly.classList.add("locked");
    if (showHubs && state.hubs.includes(h.key)) {
      el("circle", { cx, cy, r: S * 0.62, class: "hub" + (state.crossings.some((c) => c.hub === h.key) ? " done" : "") }, gHex);
    }
    if (h.harbour) sprite("m-harbour", cx + S * 0.28, cy - S * 0.3, S * 0.78, gTop, { class: "harbour-sprite" });
    if (h.harbour && owner >= 0) {
      // Own harbours: a pennant in the owner's colour.
      const px = cx - S * 0.42, py = cy - S * 0.62;
      el("path", { d: `M${px} ${py} v${S * 0.5} M${px} ${py} l${S * 0.34} ${S * 0.1} l${-S * 0.34} ${S * 0.1} z`,
        fill: state.players[owner].colour, stroke: "#3b2a1a", "stroke-width": S * 0.035, class: "harbour-owner" }, gTop);
    }
    if (h.bonus) {
      const taken = state.claimed[h.key] !== undefined;
      const g = el("g", { class: "bonus-token" + (taken ? " claimed" : "") }, gTop);
      sprite("m-discovery", cx + S * 0.38, cy + S * 0.48, S * 0.62, g);
      badge(h.bonus, cx + S * 0.38, cy + S * 0.5, S * 0.42, g);
    }
    if (!t.water && h.slots > 0 && !(state.buildings[h.key] || []).length) {
      sprite("m-site", cx, cy + S * 0.12, S * 0.55, gHex, { class: "site" });
    }
    // Features (stage 2): hills drawn as two rounded hills, marsh as reeds over water.
    if (h.feature === "hills") {
      el("path", { d: `M${cx - S * 0.62} ${cy - S * 0.18} q${S * 0.22} ${-S * 0.34} ${S * 0.44} 0 q${S * 0.18} ${-S * 0.26} ${S * 0.36} 0`,
        fill: "#b39b6e", stroke: "#6b5636", "stroke-width": S * 0.04, class: "feature hills" }, gHex);
    } else if (h.feature === "marsh") {
      const g = el("g", { class: "feature marsh" }, gHex);
      el("ellipse", { cx, cy: cy + S * 0.1, rx: S * 0.55, ry: S * 0.2, fill: "#9fc7c9", opacity: 0.75 }, g);
      for (const dx of [-0.3, -0.1, 0.12, 0.32]) {
        el("path", { d: `M${cx + S * dx} ${cy + S * 0.12} l${S * 0.04} ${-S * 0.34}`, stroke: "#4f7a3a", "stroke-width": S * 0.05, "stroke-linecap": "round" }, g);
      }
    }
    // Site tokens (stage 2): face up; the first building here takes it.
    const tok = state.tokens?.[h.key];
    if (tok) {
      const taken = state.tokenClaimed?.[h.key] !== undefined;
      const g = el("g", { class: "site-token" + (taken ? " claimed" : "") }, gTop);
      el("rect", { x: cx - S * 0.62, y: cy - S * 0.66, width: S * 0.62, height: S * 0.34, rx: S * 0.08, fill: taken ? "#ddd4c4" : "#f6e7b8", stroke: "#7a5f2a", "stroke-width": S * 0.035 }, g);
      badge(tok.code, cx - S * 0.31, cy - S * 0.49, S * 0.34, g);
      el("title", {}, g).textContent = taken ? `${tok.name} (${codeWords(tok.code)}), taken by ${state.players[state.tokenClaimed[h.key]].name}`
        : `${tok.name}: ${codeWords(tok.code)} for the first building here`;
    }
    if (mats && h.material) {
      // Trees, a peak or a clay bed, left of centre; it stays once the camp is built.
      const MAT = { clay: "m-clay", wood: "m-forest", stone: "m-mountain" };
      sprite(MAT[h.material], cx - S * 0.45, cy + S * 0.22, S * 0.72, gTop, { class: `material ${h.material}` });
    }
    if (mats && (state.cubes[h.key] || 0) > 0) {
      const g = el("g", { class: "cube-count" }, gTop);
      sprite(`cube-${h.material}`, cx - S * 0.62, cy - S * 0.22, S * 0.36, g);
      el("text", { x: cx - S * 0.34, y: cy - S * 0.12, class: "cubes" }, g).textContent = `${state.cubes[h.key]}`;
    }
    if (h.isKey) sprite("m-key", cx, cy - S * 0.44, S * 0.5, gTop, { class: "key-token" });
    (state.buildings[h.key] || []).forEach((b, i, arr) => {
      const w = S * 0.98, x = cx + (i - (arr.length - 1) / 2) * w * 0.85, y = cy + S * 0.06;
      const bt = state.buildingTypes.find((t) => t.id === b.type) || state.buildingTypes[0];
      const bk = `${h.key}#${i}`;
      const g = el("g", { class: "building" + (fresh && !seen.built.has(bk) ? " drop" : ""), style: `--pc:${state.players[b.p].colour}`, "data-hex": h.key }, gTop);
      now.built.add(bk);
      el("ellipse", { cx: x, cy: y + w * 0.38, rx: w * 0.42, ry: w * 0.1, class: "shadow" }, g);
      sprite(hasSymbol(`b-${bt.id}`) ? `b-${bt.id}` : "b-plain", x, y, w, g);
      el("title", {}, g).textContent = `${state.players[b.p].name}'s ${rename(bt.name)} — ${E.buildingVP(state, h.key, b)} VP now${state.buildingTypes.length > 1 ? `\n${bt.rules}` : ""}`;
    });
    if (handlers.coords && !t.water && !h.isKey && !(state.buildings[h.key] || []).length) {
      el("text", { x: cx, y: cy - S * 0.45, class: "hex-label", fill: t.ink }, gHex).textContent = h.key;
    }
  }

  for (const e of Object.values(edges)) {
    const [[x1, y1], [x2, y2]] = edgeLine(hexes[e.a], hexes[e.b]);
    const owner = state.dug[e.key];
    if (owner !== undefined) {
      const stranded = !link.edges.has(e.key);
      // Inked banks in the digger's colour, water down the middle.
      const isNew = fresh && !seen.dug.has(e.key);
      now.dug.add(e.key);
      const gc = el("g", { class: "canal" + (isNew ? " draw" : ""), "data-edge": e.key }, gEdge);
      el("line", { x1, y1, x2, y2, class: "canal-ink", pathLength: 1 }, gc);
      el("line", { x1, y1, x2, y2, stroke: state.players[owner].colour, "stroke-dasharray": BANK_DASH[owner % BANK_DASH.length] || null, class: "canal-bank" + (crossingEdges.has(e.key) ? " crossing" : "") }, gc);
      const l = el("line", { x1, y1, x2, y2, class: "canal-water" + (stranded ? " stranded" : ""), pathLength: 1 }, gc);
      if (!stranded) el("line", { x1: x1 + (x2 - x1) * 0.18, y1: y1 + (y2 - y1) * 0.18, x2: x2 - (x2 - x1) * 0.18, y2: y2 - (y2 - y1) * 0.18, class: "canal-shine" }, gc);
      el("title", {}, l).textContent = `${state.players[owner].name}'s canal${stranded ? " (not yet linked to the sea)" : ""}`;
    } else if (canDigAny && E.canDig(state, e.key).ok) {
      const cost = E.digCost(state, e.key), swans = E.swanOwed(state, e.key).length ? ", 1 of it to the Swans" : "";
      // A land animal's dig away from the network: legal, but cut off until linked.
      const remote = !E.extendsNetwork(state, e.key, link);
      el("line", { x1, y1, x2, y2, class: "dig-hint" + (remote ? " remote" : "") }, gEdge);
      const hit = el("line", { x1, y1, x2, y2, class: "dig-target" }, gEdge);
      hit.dataset.info = `Dig a canal by ${placeName(state, e.a)}: ${cost} money${swans}${remote ? "\nAway from the water: cut off until someone links it" : ""}`;
      el("title", {}, hit).textContent = `dig here for ${cost}${swans}${remote ? " (away from the network: cut off until someone links it to the sea)" : ""}`;
      hit.addEventListener("click", () => handlers.onDig(e.key));
    }
  }

  // The harbour draft (stage 3): each free harbour is a target; a deep one costs a premium.
  if (live && state.turn?.phase === "harbour" && handlers.onHarbour) {
    for (const hk of E.draftChoices(state)) {
      const [cx, cy] = centre(hexes[hk]), cost = E.harbourPremium(state, hk);
      const g = el("g", { class: "harbour-choice" }, gTop);
      el("circle", { cx, cy, r: S * 0.78, class: "harbour-ring" }, g);
      if (cost) el("text", { x: cx, y: cy + S * 0.72, class: "bonus", "text-anchor": "middle" }, g).textContent = `−${cost}M`;
      el("title", {}, g).textContent = `take ${harbourName(state, hk)}${cost ? ` (deep: it costs ${cost} of your starting money)` : ""}`;
      g.addEventListener("click", () => handlers.onHarbour(hk));
    }
  }

  // Harbour mouths: the corners where canals start. A corner sits at the
  // centroid of the three hex centres that meet there.
  for (const c of E.harbourMouths(state)) {
    const pts = c.split("/").map((k) => { const [q, r] = k.split(",").map(Number); return centre({ q, r }); });
    const x = pts.reduce((a, p) => a + p[0], 0) / 3, y = pts.reduce((a, p) => a + p[1], 0) / 3;
    const owner = (state.harbours || []).findIndex((hk) => c.split("/").includes(hk));
    const dot = el("circle", { cx: x, cy: y, r: S * 0.14, class: "mouth" }, gTop);
    if (owner >= 0) dot.setAttribute("style", `stroke: ${state.players[owner].colour}`);
    el("title", {}, dot).textContent = owner >= 0 ? `${state.players[owner].name}'s harbour mouth: canals start here` : "harbour mouth: canals start here";
  }
  if (!handlers.still) seen = now;
}

/**
 * A player's technology board (brainstorm-stage-3.md 5): the open centre, six
 * inner slots and twelve outer ones, each showing the building token still on
 * it. An emptied slot shows what it printed (+1 income on the inner ring).
 * Slots this player can take now are outlined; the rest need a leap.
 */
/**
 * A player's lodge as a honeycomb. `opts` (all optional) make it interactive:
 * pickable (a Set of slot ids that can be built now), selected (a slot id),
 * onPick(slotId), onHover(slot or null). Without them it is a picture.
 */
export function renderTechBoard(state, pi, size = 15, opts = {}) {
  const NS2 = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS2, "svg");
  const p = state.players[pi], taken = p.taken || [];
  const R3 = Math.sqrt(3);
  const pos = (q, r) => [size * R3 * (q + r / 2), size * 1.5 * r];
  const hexPts = (x, y) => Array.from({ length: 6 }, (_, k) => {
    const a = (Math.PI / 180) * (60 * k - 30);
    return `${x + size * 0.96 * Math.cos(a)},${y + size * 0.96 * Math.sin(a)}`;
  }).join(" ");
  const place = (id) => {
    if (id === "centre") return [0, 0];
    const i = Number(id.slice(1)), d = NEIGHBOURS[i], e = NEIGHBOURS[(i + 1) % 6];
    return id[0] === "I" ? d : id[0] === "C" ? [2 * d[0], 2 * d[1]] : [d[0] + e[0], d[1] + e[1]];
  };
  const SECTOR_FILL = ["#d8e7ef", "#efe2cf", "#dfe9d6", "#f3e3c3", "#ead9e6", "#e2e2f0"];
  const all = [{ id: "centre" }, ...state.tech.slots];
  const xs = [], ys = [];
  for (const x of all) {
    const [cx, cy] = pos(...place(x.id));
    xs.push(cx); ys.push(cy);
    const g = el("g", { class: "tech-slot" }, svg);
    // The title comes first in the group: browsers that show SVG tooltips look for it there.
    const tip = x.id === "centre" ? null : el("title", {}, g);
    if (x.id === "centre") {
      el("polygon", { points: hexPts(cx, cy), fill: "#fbf6ea", stroke: "#8a7350", "stroke-width": 1 }, g);
      continue;
    }
    const sector = state.tech.sectors.indexOf(x.sector), gone = taken.includes(x.id);
    const near = !gone && E.slotReachable(state, pi, x.id);
    el("polygon", { points: hexPts(cx, cy), fill: gone ? "#fbf6ea" : SECTOR_FILL[sector % 6],
      stroke: near ? state.players[pi].colour : "#8a7350", "stroke-width": near ? 2.2 : 0.8, class: gone ? "taken" : "" }, g);
    if (!gone) sprite(hasSymbol(`b-${x.token}`) ? `b-${x.token}` : "b-plain", cx, cy, size * 1.25, g);
    else if (x.income) el("text", { x: cx, y: cy + size * 0.3, "text-anchor": "middle", "font-size": size * 0.8, class: "tech-income" }, g).textContent = `+${x.income}`;
    const bt = state.buildingTypes.find((b) => b.id === x.token);
    const plays = E.techLevel(state) >= (x.ring === "inner" ? 1 : 2);
    if (plays && gone) el("text", { x: cx, y: cy - size * 0.35, "text-anchor": "middle", "font-size": size * 0.42, class: "tech-name" }, g).textContent = rename(x.name);
    tip.textContent = `${x.sector}, ${x.ring === "inner" ? "inner" : "outer"} slot: ${gone ? "built" : `a ${rename(bt?.name || x.token)} to place`}`
      + `${x.income ? `; +${x.income} income when built` : ""}${gone ? "" : near ? "; can be built now" : `; out of reach: a leap costs ${state.config.techLeapCost} pearl`}`
      + (plays ? `\n${rename(x.name)}${gone ? " (yours)" : ""}: ${x.text}` : "");
    g.dataset.slot = x.id;
    if (opts.selected === x.id) g.classList.add("selected");
    if (opts.onHover) {
      g.addEventListener("pointerenter", () => opts.onHover(x));
      g.addEventListener("pointerleave", () => opts.onHover(null));
      g.addEventListener("focus", () => opts.onHover(x));
      g.addEventListener("blur", () => opts.onHover(null));
      g.setAttribute("tabindex", "0");
    }
    if (opts.onPick && opts.pickable?.has(x.id)) {
      g.classList.add("pickable");
      g.setAttribute("role", "button");
      g.addEventListener("click", () => opts.onPick(x.id));
      g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); opts.onPick(x.id); } });
    }
  }
  const pad = size + 2;
  svg.setAttribute("viewBox", `${Math.min(...xs) - pad} ${Math.min(...ys) - pad} ${Math.max(...xs) - Math.min(...xs) + 2 * pad} ${Math.max(...ys) - Math.min(...ys) + 2 * pad}`);
  // Capstones: a ring on the outer edge of a sector its holder finished.
  for (const [sector, owner] of Object.entries(state.capstones || {})) {
    if (owner !== pi) continue;
    const i = state.tech.sectors.indexOf(sector), [cx, cy] = pos(...place(`C${i}`));
    const g = el("g", {}, svg);
    el("circle", { cx, cy, r: size * 0.55, fill: "#f6d77a", stroke: "#7a5f2a", "stroke-width": 1.2 }, g);
    el("text", { x: cx, y: cy + size * 0.2, "text-anchor": "middle", "font-size": size * 0.55, class: "tech-name" }, g).textContent = "★";
    el("title", {}, g).textContent = `Mastery, ${rename(E.CAPSTONES[sector]?.name)}: ${E.CAPSTONES[sector]?.text}`;
  }
  svg.setAttribute("class", "tech-board");
  svg.setAttribute("style", `--pc:${p.colour}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `${p.name}'s lodge: ${state.tech.slots.length - taken.length} tokens left`);
  return svg;
}

/**
 * A snapshot of part of the board, for the rules: the board drawn as at the
 * table (still, not clickable), cropped to the given hexes. opts: route (edge
 * keys drawn as a highlighted path), labels ([{ hex, text }] pinned to hexes),
 * focus (hex keys outlined), pad (extra margin in hex radii).
 */
export function renderExcerpt(state, hexKeys, opts = {}) {
  const svg = document.createElementNS(NS, "svg");
  renderBoard(svg, state, { still: true, interactive: false });
  const { hexes } = state.board;
  const keys = hexKeys.filter((k) => hexes[k]);
  const pts = keys.map((k) => centre(hexes[k]));
  const pad = S * (opts.pad ?? 1.05);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const minX = Math.min(...xs) - pad, minY = Math.min(...ys) - pad;
  svg.setAttribute("viewBox", `${minX} ${minY} ${Math.max(...xs) + pad - minX} ${Math.max(...ys) + pad - minY}`);
  const top = el("g", { class: "excerpt-notes" }, svg);
  if (opts.isolate) {
    // Fade everything but the given hexes.
    const holes = keys.map((k) => { const [cx, cy] = centre(hexes[k]); return "M" + corners(cx, cy).map((p) => p.join(",")).join("L") + "Z"; }).join("");
    el("path", { d: `M${minX - S},${minY - S}h${4 * S + Math.max(...xs) - minX}v${4 * S + Math.max(...ys) - minY}h${-(4 * S + Math.max(...xs) - minX)}Z${holes}`, "fill-rule": "evenodd", class: "excerpt-fade" }, top);
  }
  for (const hk of opts.focus || []) {
    if (!hexes[hk]) continue;
    const [cx, cy] = centre(hexes[hk]);
    el("polygon", { points: corners(cx, cy).map((p) => p.join(",")).join(" "), class: "excerpt-focus" }, top);
  }
  if (opts.route?.length) {
    for (const ek of opts.route) {
      const e = state.board.edges[ek];
      if (!e) continue;
      const [[x1, y1], [x2, y2]] = edgeLine(hexes[e.a], hexes[e.b]);
      el("line", { x1, y1, x2, y2, class: "excerpt-route" }, top);
    }
  }
  for (const { hex, text, dx = 0, dy = -0.62 } of opts.labels || []) {
    if (!hexes[hex]) continue;
    const [cx, cy] = centre(hexes[hex]);
    const g = el("g", { class: "excerpt-label" }, top);
    const w = Math.max(S * 0.9, text.length * S * 0.25 + S * 0.35);
    el("rect", { x: cx + dx * S - w / 2, y: cy + dy * S - S * 0.25, width: w, height: S * 0.5, rx: S * 0.14 }, g);
    el("text", { x: cx + dx * S, y: cy + dy * S + S * 0.13 }, g).textContent = text;
  }
  svg.setAttribute("class", "board excerpt");
  svg.setAttribute("role", "img");
  return svg;
}
