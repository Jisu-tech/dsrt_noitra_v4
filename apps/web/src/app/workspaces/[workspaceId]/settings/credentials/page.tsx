import { notFound, redirect } from "next/navigation";
import { UuidV1, WorkspaceEntryV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { authenticatedActor, reportApiFailure } from "@/lib/http/api";
import { ServiceUnavailable } from "@/components/system/service-unavailable";
import { CredentialSettings } from "@/components/settings/credential-settings";
import { MODEL_EXECUTION_RELEASED_V1 } from "@noitra/runtime-config";
import { workspaceServiceError } from "@/lib/workspace-service-error";

export const dynamic = "force-dynamic";
type PageContext = { params: Promise<{ workspaceId: string }> };

export default async function CredentialSettingsPage(context: PageContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) {
    const requestId = reportApiFailure("auth.credentials_page", error);
    return <ServiceUnavailable title="Sign-in service temporarily unavailable"
      detail={`Your sign-in could not be checked. Try again shortly. Reference: ${requestId}`} />;
  }
  if (!actor) redirect("/sign-in");
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) notFound();
  try {
    const rows = await queryRows<{ entry: unknown }>("web",
      "select private.get_entry($1::uuid,$2::uuid) as entry", [actor, workspaceId]);
    const parsed = WorkspaceEntryV1.safeParse(rows[0]?.entry);
    if (!parsed.success) return <ServiceUnavailable title="Workspace service returned an invalid response" />;
    return <CredentialSettings workspaceId={parsed.data.workspaceId} workspaceLabel={parsed.data.workspaceLabel}
      modelExecutionReleased={MODEL_EXECUTION_RELEASED_V1} />;
  } catch (error) {
    if (error instanceof Error && error.message.includes("NOT_FOUND")) notFound();
    const requestId = reportApiFailure("workspace.credentials_entry", error);
    const message = workspaceServiceError(error);
    return <ServiceUnavailable {...message} detail={`${message.detail} Reference: ${requestId}`} />;
  }
}
