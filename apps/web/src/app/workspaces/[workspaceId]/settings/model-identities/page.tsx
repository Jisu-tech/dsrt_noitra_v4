import { ModelIdentityReview } from "@/components/settings/model-identity-review";
import { notFound, redirect } from "next/navigation";
import { UuidV1, WorkspaceEntryV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { authenticatedActor, reportApiFailure } from "@/lib/http/api";
import { ServiceUnavailable } from "@/components/system/service-unavailable";
import { workspaceServiceError } from "@/lib/workspace-service-error";

export const dynamic = "force-dynamic";

export default async function ModelIdentitiesPage({ params }: { params: Promise<{ workspaceId: string }> }) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch { return <ServiceUnavailable title="Sign-in service temporarily unavailable" detail="Try again shortly." />; }
  if (!actor) redirect("/sign-in");
  const { workspaceId } = await params;
  if (!UuidV1.safeParse(workspaceId).success) notFound();
  try {
    const rows = await queryRows<{ entry: unknown }>("web",
      "select private.get_entry($1::uuid,$2::uuid) as entry", [actor, workspaceId]);
    const parsed = WorkspaceEntryV1.safeParse(rows[0]?.entry);
    if (!parsed.success) return <ServiceUnavailable title="Workspace service returned an invalid response" />;
    return <ModelIdentityReview workspaceId={parsed.data.workspaceId} />;
  } catch (error) {
    if (error instanceof Error && error.message.includes("NOT_FOUND")) notFound();
    const requestId = reportApiFailure("workspace.model_identity_entry", error);
    const message = workspaceServiceError(error);
    return <ServiceUnavailable {...message} detail={`${message.detail} Reference: ${requestId}`} />;
  }
}
