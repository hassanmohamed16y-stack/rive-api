/**
 * Colour given to a variant created without one. The database column has no default
 * (migration 20260928000000 dropped it), so every create path sets this value itself.
 */
export const DEFAULT_VARIANT_COLOR_HEX = "#945958";
