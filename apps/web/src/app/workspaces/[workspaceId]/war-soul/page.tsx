import { notFound, redirect } from "next/navigation";
import { UuidV1, WorkspaceEntryV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { MODEL_EXECUTION_RELEASED_V1, webRuntimeConfig } from "@noitra/runtime-config";
import { authenticatedActor, reportApiFailure } from "@/lib/http/api";
import { ServiceUnavailable } from "@/components/system/service-unavailable";
import { WarSoulChat } from "@/components/work/war-soul-chat";
import { workspaceServiceError } from "@/lib/workspace-service-error";

type PageContext = { params: Promise<{ workspaceId: string }> };
export const dynamic = "force-dynamic";

export default async function WarSoulPage(context: PageContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch { return <ServiceUnavailable title="Sign-in service temporarily unavailable" detail="Your sign-in could not be checked. Try again shortly." />; }
  if (!actor) redirect("/sign-in");
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) notFound();
  let rows: Array<{ entry: unknown }>;
  let warSoulByokEnabled: boolean;
  let demoExecutionAvailable: boolean;
  try {
    const config = webRuntimeConfig(process.env);
    warSoulByokEnabled = MODEL_EXECUTION_RELEASED_V1 && config.NOITRA_PRODUCT_PROFILE === "live"
      && config.NOITRA_WAR_SOUL_BYOK_PROFILE === "enabled";
    demoExecutionAvailable = config.NOITRA_DEMO_EXECUTION_PROFILE === "enabled"
      && config.NOITRA_DEMO_OWNER_ID === actor && config.NOITRA_DEMO_WORKSPACE_ID === workspaceId;
    rows = await queryRows<{ entry: unknown }>("web", "select private.get_entry($1::uuid,$2::uuid) as entry", [actor, workspaceId]);
  } catch (error) {
    if (error instanceof Error && error.message.includes("NOT_FOUND")) notFound();
    const requestId = reportApiFailure("workspace.war_entry", error);
    const message = workspaceServiceError(error);
    return <ServiceUnavailable {...message} detail={`${message.detail} Reference: ${requestId}`} />;
  }
  const parsed = WorkspaceEntryV1.safeParse(rows[0]?.entry);
  if (!parsed.success) return <ServiceUnavailable title="Workspace service returned an invalid response" />;
  const allowed = parsed.data.enabledModes.includes("war_soul");
  return <WarSoulChat workspaceId={workspaceId} workspaceLabel={parsed.data.workspaceLabel}
    available={allowed && warSoulByokEnabled} workspaceAllowed={allowed}
    executionReleased={MODEL_EXECUTION_RELEASED_V1} demoExecutionAvailable={demoExecutionAvailable} />;
}
