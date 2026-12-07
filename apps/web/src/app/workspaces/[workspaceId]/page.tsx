import { notFound, redirect } from "next/navigation";
import { UuidV1, WorkspaceEntryV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { MODEL_EXECUTION_RELEASED_V1, webRuntimeConfig } from "@noitra/runtime-config";
import { authenticatedActor, reportApiFailure } from "@/lib/http/api";
import { WorkChat } from "@/components/work/work-chat";
import { ServiceUnavailable } from "@/components/system/service-unavailable";
import { projectExecutableWorkspaceModes } from "@/lib/workspace-capabilities";
import { workspaceServiceError } from "@/lib/workspace-service-error";

type PageContext = { params: Promise<{ workspaceId: string }> };

export const dynamic = "force-dynamic";

export default async function WorkspacePage(context: PageContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch { return <ServiceUnavailable title="Sign-in service temporarily unavailable" detail="Your sign-in could not be checked. Try again shortly." />; }
  if (!actor) redirect("/sign-in");
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) notFound();
  let rows: Array<{ entry: unknown }>;
  let runtimeProfile: ReturnType<typeof webRuntimeConfig>;
  try {
    runtimeProfile = webRuntimeConfig(process.env);
    rows = await queryRows<{ entry: unknown }>("web", "select private.get_entry($1::uuid,$2::uuid) as entry", [actor, workspaceId]);
  } catch (error) {
    if (error instanceof Error && error.message.includes("NOT_FOUND")) notFound();
    const requestId = reportApiFailure("workspace.entry", error);
    const message = workspaceServiceError(error);
    return <ServiceUnavailable {...message} detail={`${message.detail} Reference: ${requestId}`} />;
  }
  const parsed = WorkspaceEntryV1.safeParse(rows[0]?.entry);
  if (!parsed.success) return <ServiceUnavailable title="Workspace service returned an invalid response" />;
  const entry = WorkspaceEntryV1.parse({
    ...projectExecutableWorkspaceModes(parsed.data),
    executionProfile: runtimeProfile.NOITRA_PRODUCT_PROFILE === "live"
      ? MODEL_EXECUTION_RELEASED_V1 ? "live" : "disabled" : "fixture",
    workByokEnabled: MODEL_EXECUTION_RELEASED_V1 && runtimeProfile.NOITRA_WORK_BYOK_PROFILE === "enabled"
      && parsed.data.enabledModes.includes("work"),
    demoExecutionAvailable: runtimeProfile.NOITRA_DEMO_EXECUTION_PROFILE === "enabled"
      && runtimeProfile.NOITRA_DEMO_OWNER_ID === actor && runtimeProfile.NOITRA_DEMO_WORKSPACE_ID === workspaceId,
  });
  return <WorkChat entry={entry} />;
}
