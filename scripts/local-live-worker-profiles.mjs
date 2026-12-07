const profileOptions = Object.freeze({
  NOITRA_ASSESSMENT_PROFILE: ["disabled", "deterministic"],
  NOITRA_PLANNING_PROFILE: ["disabled", "deterministic"],
  NOITRA_ROUTING_PROFILE: ["disabled", "enabled"],
  NOITRA_EVALUATION_PIPELINE_PROFILE: ["disabled", "enabled"],
  NOITRA_BILLING_IMPORT_PROFILE: ["disabled", "enabled"],
  NOITRA_REGISTRY_SCAN_PROFILE: ["disabled", "enabled"],
  NOITRA_INTAKE_PROFILE: ["disabled", "enabled"],
  // Dispatch is a global release gate. This launcher never permits an env-file
  // value to override it; model sends remain disabled until N4-16 release.
  NOITRA_MODEL_EXECUTION_PROFILE: ["disabled"],
});

export function resolveLocalLiveWorkerProfiles(readValue) {
  if (typeof readValue !== "function") throw new Error("WORKER_PROFILE_READER_REQUIRED");
  const resolved = {};
  for (const [name, allowed] of Object.entries(profileOptions)) {
    const configured = readValue(name);
    const value = configured === undefined || configured === "" ? "disabled" : configured;
    if (!allowed.includes(value)) throw new Error(`WORKER_PROFILE_INVALID:${name}`);
    resolved[name] = value;
  }
  return Object.freeze(resolved);
}
