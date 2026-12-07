export function originForbiddenMessage(appOrigin: string | undefined): string {
  let canonicalOrigin: string | null = null;
  try {
    const parsed = new URL(appOrigin ?? "");
    if (parsed.protocol === "http:" || parsed.protocol === "https:") canonicalOrigin = parsed.origin;
  } catch {
    // Invalid or missing configuration must not be echoed into the response.
  }
  return canonicalOrigin
    ? `This page was opened from a different app address. Open Noitra at ${canonicalOrigin} and try again.`
    : "This page was opened from a different app address. Return to Noitra’s configured app address and try again.";
}
