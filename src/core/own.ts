/**
 * Read a record keyed by caller-supplied strings.
 *
 * A plain `record[key]` also finds names inherited from Object.prototype ("constructor",
 * "__proto__", ...), so an id that does not exist can look as if it does (NCR-2026-003).
 */
export function own<T>(record: { readonly [key: string]: T }, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
