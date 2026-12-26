// Test card sets: a small file of new cards laid over the game's own list
// (cards/cards.csv), which stays as it is. A row's `replaces` names the ids of
// the cards it takes the place of. A row with no deck is a change to a card
// already there: its filled columns are laid over that card's own.
//
//   six-animals: docs/species-and-cards.md 11
//   two-colours: that set, with docs/species-and-cards.md 9.2 and 9.5 over it (12)
//   four-kinds: that set, with the kinds of 3.2 and the animals that lend over it (13)
//   arrives: that set, with the animals that arrive and tell over it (14)
//   send-home: that set, with three animals that send others home from the fair (15)
//   marks: that set, with two animals that lay face-down marks in the fair (16)

/** The card rows with a set laid over them: replaced cards out, new cards in. */
export function applyCardSet(rows, set) {
  if (!set?.length) return rows;
  const filled = (r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== "" && v != null));
  const patch = new Map(set.filter((r) => r.id && !r.deck).map((r) => [r.id, filled(r)]));
  if (patch.size) { rows = rows.map((r) => (patch.has(r.id) ? { ...r, ...patch.get(r.id) } : r)); set = set.filter((r) => r.deck); }
  const out = new Set(set.flatMap((r) => String(r.replaces || "").split(/\s+/).filter(Boolean)));
  const fresh = new Set(set.map((r) => r.id));
  return [...rows.filter((r) => !out.has(r.id) && !fresh.has(r.id)), ...set.filter((r) => r.id)];
}

/** Several sets, one over the other. */
export const applyCardSets = (rows, sets) => sets.reduce((r, set) => applyCardSet(r, set), rows);

// Each set is one or more files, laid on in order.
export const CARD_SETS = {
  v2: { name: "The fair as it is", files: [] },
  "six-animals": { name: "With six new animals (test)", files: ["cards/alternatives/six-animals.csv"] },
  "two-colours": { name: "The six, and two-coloured animals and pearl prices (test)", files: ["cards/alternatives/six-animals.csv", "cards/alternatives/two-colours.csv"] },
  "four-kinds": { name: "All of those, four kinds, and animals that lend a hand (test)",
    files: ["cards/alternatives/six-animals.csv", "cards/alternatives/two-colours.csv", "cards/alternatives/kinds.csv", "cards/alternatives/lends.csv"] },
  arrives: { name: "All of those, and animals that arrive with a gift or tell a tale (test)",
    files: ["cards/alternatives/six-animals.csv", "cards/alternatives/two-colours.csv", "cards/alternatives/kinds.csv", "cards/alternatives/lends.csv", "cards/alternatives/arrives.csv"] },
  "send-home": { name: "All of those, and animals sent home from the market (test)",
    files: ["cards/alternatives/six-animals.csv", "cards/alternatives/two-colours.csv", "cards/alternatives/kinds.csv", "cards/alternatives/lends.csv", "cards/alternatives/arrives.csv", "cards/alternatives/send-home.csv"] },
  marks: { name: "All of those, and marks laid in the market (test)",
    files: ["cards/alternatives/six-animals.csv", "cards/alternatives/two-colours.csv", "cards/alternatives/kinds.csv", "cards/alternatives/lends.csv", "cards/alternatives/arrives.csv", "cards/alternatives/send-home.csv", "cards/alternatives/marks.csv"] },
};
