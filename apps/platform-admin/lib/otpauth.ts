/** The key (base32) inside an otpauth:// address, for people who type it instead of scanning. */
export function keyOf(otpauthUri: string): string | null {
  try {
    const url = new URL(otpauthUri);
    if (url.protocol !== "otpauth:") return null;
    return url.searchParams.get("secret");
  } catch {
    return null;
  }
}

/** "ABCDEFGH…" as "ABCD EFGH …", easier to read and type. */
export function groupKey(key: string): string {
  return key.match(/.{1,4}/g)?.join(" ") ?? key;
}
