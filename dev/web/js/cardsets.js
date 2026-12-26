// Test card sets: a small file of new cards laid over the game's own list
// (cards/cards.csv), which stays as it is. A row's `replaces` names the ids of
// the cards it takes the place of.
//
//   six-animals: cards/alternatives/six-animals.csv, docs/species-and-cards.md 10

/** The card rows with a set laid over them: replaced cards out, new cards in. */
export function applyCardSet(rows, set) {
  if (!set?.length) return rows;
  const out = new Set(set.flatMap((r) => String(r.replaces || "").split(/\s+/).filter(Boolean)));
  const fresh = new Set(set.map((r) => r.id));
  return [...rows.filter((r) => !out.has(r.id) && !fresh.has(r.id)), ...set.filter((r) => r.id)];
}

export const CARD_SETS = {
  v2: { name: "The fair as it is", file: null },
  "six-animals": { name: "With six new animals (test)", file: "cards/alternatives/six-animals.csv" },
};
