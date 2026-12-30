// Shared HTTP(S) URL validation used across main, server, and v2 routes/runners.

/** Parses an http or https address with a host and no credentials or whitespace; undefined otherwise. */
export function parseHttpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || value === "" || value !== value.trim() || /\s/.test(value)) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "" || url.username !== "" || url.password !== "") {
      return undefined;
    }
    return url;
  } catch {
    return undefined;
  }
}
