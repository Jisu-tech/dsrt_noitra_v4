type WorkspaceWithModes = {
  workspaceId: string;
  workspaceLabel: string;
  enabledModes: Array<"work" | "war_soul" | "war_noitra">;
};

/** Only modes with a complete quote/admission surface are executable in this app build. */
export function projectExecutableWorkspaceModes<T extends WorkspaceWithModes>(workspace: T): Omit<T, "enabledModes"> & { enabledModes: "work"[] } {
  return { ...workspace, enabledModes: workspace.enabledModes.filter((mode): mode is "work" => mode === "work") };
}

export function projectExecutableWorkspaceModeList<T extends WorkspaceWithModes>(workspaces: T[]): Array<Omit<T, "enabledModes"> & { enabledModes: "work"[] }> {
  return workspaces.map(projectExecutableWorkspaceModes);
}
