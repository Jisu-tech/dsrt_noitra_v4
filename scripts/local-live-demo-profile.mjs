const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function resolveLocalLiveDemoProfile(readEnv) {
  const profile = readEnv("NOITRA_DEMO_EXECUTION_PROFILE") ?? "disabled";
  const ownerId = readEnv("NOITRA_DEMO_OWNER_ID");
  const workspaceId = readEnv("NOITRA_DEMO_WORKSPACE_ID");
  if (profile !== "disabled" && profile !== "enabled") {
    throw new Error("LIVE_DEMO_PROFILE_INVALID:NOITRA_DEMO_EXECUTION_PROFILE");
  }
  if (profile === "disabled") {
    if (ownerId !== undefined || workspaceId !== undefined) {
      throw new Error("LIVE_DEMO_PROFILE_INVALID:DISABLED_SCOPE_PRESENT");
    }
    return { NOITRA_DEMO_EXECUTION_PROFILE: "disabled" };
  }
  if (ownerId === undefined || workspaceId === undefined) {
    throw new Error("LIVE_DEMO_PROFILE_INVALID:SCOPE_REQUIRED");
  }
  if (!UUID.test(ownerId) || !UUID.test(workspaceId)) {
    throw new Error("LIVE_DEMO_PROFILE_INVALID:SCOPE_UUID");
  }
  return {
    NOITRA_DEMO_EXECUTION_PROFILE: "enabled",
    NOITRA_DEMO_OWNER_ID: ownerId.toLowerCase(),
    NOITRA_DEMO_WORKSPACE_ID: workspaceId.toLowerCase(),
  };
}
