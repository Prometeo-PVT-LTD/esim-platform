/** A value exactly as Postgres stores it in a jsonb column. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

/** What a caller may put in details. Dates, bigints and undefined are converted. */
export type AuditDetailsValue =
  | string
  | number
  | boolean
  | bigint
  | Date
  | null
  | undefined
  | readonly AuditDetailsValue[]
  | AuditDetails;
export interface AuditDetails {
  readonly [key: string]: AuditDetailsValue;
}

export const REDACTED = "[redacted]";

/** A field whose name contains one of these words, in any letter case, is redacted. */
const SECRET_NAME = /password|secret|token|key|totp|pin|puk|authorization/i;

/** Half of a surrogate pair. Like the NUL character, jsonb cannot store it. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/** Thrown when details cannot be stored as they are. Names the field, never its value. */
export class AuditDetailsError extends Error {
  override readonly name = "AuditDetailsError";

  constructor(path: string, problem: string) {
    super(`Audit ${path}: ${problem}`);
  }
}

/**
 * Makes details safe to store: secret fields become "[redacted]" at every level, and
 * everything else becomes plain JSON. The result is both what is stored and what is
 * hashed, so nothing may be left that JSON or jsonb would change or drop:
 * - a Date becomes an ISO 8601 string, a bigint a decimal string, undefined null
 * - anything else that is not plain JSON is refused, such as NaN, a function, a Map, a
 *   class instance (convert a Decimal to a string first) or an object inside itself
 *
 * Only field names are checked. A secret inside the value of a harmless field is not
 * found, so never pass raw error messages, headers or request bodies.
 */
export function redactDetails(details: AuditDetails): JsonObject {
  if (!isPlainObject(details)) throw new AuditDetailsError("details", "must be a plain object");
  return toJsonObject(details, "details", []);
}

/** True for an object literal: not an array, a Date, a Map or another class instance. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function toJsonObject(
  value: Record<string, unknown>,
  path: string,
  parents: readonly object[],
): JsonObject {
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new AuditDetailsError(path, "a symbol cannot be a field name");
  }
  const inside = enter(value, path, parents);
  // fromEntries, not assignment, so a field named "__proto__" is kept as a normal field.
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => {
      checkText(name, `${path} (a field name)`);
      if (SECRET_NAME.test(name)) return [name, REDACTED];
      return [name, toJson(item, `${path}.${name}`, inside)];
    }),
  );
}

function toJson(value: unknown, path: string, parents: readonly object[]): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return checkText(value, path);
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AuditDetailsError(path, "must be a finite number");
    return value === 0 ? 0 : value; // -0 is stored as 0
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new AuditDetailsError(path, "is not a valid date");
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    const inside = enter(value, path, parents);
    // Array.from also visits the empty places of a sparse array.
    return Array.from(value, (item: unknown, index) => toJson(item, `${path}[${index}]`, inside));
  }
  if (isPlainObject(value)) return toJsonObject(value, path, parents);
  throw new AuditDetailsError(path, "is not plain JSON; convert it to a string first");
}

/** Adds a value to the objects being visited. Refuses one that is inside itself. */
function enter(value: object, path: string, parents: readonly object[]): readonly object[] {
  if (parents.includes(value)) throw new AuditDetailsError(path, "contains itself");
  return [...parents, value];
}

function checkText(text: string, path: string): string {
  if (text.includes("\u0000") || LONE_SURROGATE.test(text)) {
    throw new AuditDetailsError(path, "contains a character the database cannot store");
  }
  return text;
}
