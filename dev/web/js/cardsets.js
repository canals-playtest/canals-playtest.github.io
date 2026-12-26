// Test card sets: a small file of new cards laid over the game's own list
// (cards/cards.csv), which stays as it is. A row's `replaces` names the ids of
// the cards it takes the place of.
//
//   six-animals: docs/species-and-cards.md 11
//   two-colours: that set, with docs/species-and-cards.md 9.2 and 9.5 over it (12)

/** The card rows with a set laid over them: replaced cards out, new cards in. */
export function applyCardSet(rows, set) {
  if (!set?.length) return rows;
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
};
