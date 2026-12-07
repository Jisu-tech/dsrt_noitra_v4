/** Parse the single canonical public origin used by auth callbacks. */
export function configuredAuthAppOrigin(value: string | undefined): URL | null {
  try {
    const origin = new URL(value ?? "");
    if ((origin.protocol !== "https:" && !(origin.protocol === "http:" && origin.hostname === "localhost"))
      || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) return null;
    return new URL(origin.origin);
  } catch {
    return null;
  }
}
