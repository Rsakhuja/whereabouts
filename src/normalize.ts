// Lowercase, strip accents, turn punctuation into spaces, collapse whitespace.
// Parentheses and commas are NOT stripped or split: "Gdańsk (or Gdynia)" must not
// exact-match "Gdańsk". Non-Latin script normalizes to "" (callers handle that case).
export function normalize(str: string): string {
  return str
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Like normalize() but keeps letters and digits in every script, so "Київ" and "Львів"
// stay distinct. Used for verdict lookup keys, where a collision would reuse a wrong verdict.
export function keyForm(str: string): string {
  return str
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
