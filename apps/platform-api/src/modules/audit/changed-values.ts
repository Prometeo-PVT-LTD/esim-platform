import type { AuditDetails, AuditDetailsValue } from "./redact-details.js";

/**
 * The audit details of a change: the given fields before and after it. Free text, such as
 * notes, can hold anything and an audit row can never be deleted. So of the fields in
 * `freeText` only the names are kept, in `textChanged`, never the old or the new text.
 */
export function changedValues<Field extends string>(
  fields: readonly Field[],
  freeText: readonly NoInfer<Field>[],
  before: Readonly<Partial<Record<Field, AuditDetailsValue>>>,
  after: Readonly<Partial<Record<Field, AuditDetailsValue>>>,
): AuditDetails {
  const shown = fields.filter((field) => !freeText.includes(field));
  const textChanged = fields.filter((field) => freeText.includes(field));
  const pick = (from: Readonly<Partial<Record<Field, AuditDetailsValue>>>) =>
    Object.fromEntries(shown.map((field) => [field, from[field]]));
  return {
    before: pick(before),
    after: pick(after),
    ...(textChanged.length > 0 && { textChanged }),
  };
}
