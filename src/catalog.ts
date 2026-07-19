import rawCatalog from "./data/catalog.json" with { type: "json" };

import { CatalogSchema, type CatalogEntry } from "./schemas.js";

export const catalog = CatalogSchema.parse(rawCatalog);

const entriesById = new Map(
  catalog.entries.map((entry) => [entry.id, entry] as const),
);

export function getCatalogEntry(id: string): CatalogEntry | undefined {
  return entriesById.get(id);
}
