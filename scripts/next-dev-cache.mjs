/** Select the current dev output and prevent reuse of the known mixed-version session cache. */
export function resolveNoitraNextDevDistDir(requested) {
  if (requested === undefined || requested === ".next-dev-session") return ".next-dev";
  return requested;
}

/** Use the cache path proven by the full production build unless an operator pins another path. */
export function resolveNoitraNextProdDistDir(requested) {
  return requested === undefined ? ".next-prod-build" : requested;
}
