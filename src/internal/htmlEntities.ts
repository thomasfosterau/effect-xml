/**
 * The HTML named-entity table, in its own module so a bundler can drop it
 * from a bundle that only parses XML (which never references it).
 */
import { type EntityTable, xmlEntities } from "./entities.ts";
import { htmlNamedEntities } from "./htmlEntities.generated.ts";

/**
 * XML predefined entities plus the complete WHATWG named character reference set
 * (~2,125 entries), keyed by name without the trailing `;`.
 */
export const htmlEntities: EntityTable = {
  ...htmlNamedEntities,
  ...xmlEntities,
};
