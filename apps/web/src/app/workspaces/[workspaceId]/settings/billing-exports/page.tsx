import { notFound, redirect } from "next/navigation";
import { UuidV1, WorkspaceEntryV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { authenticatedActor } from "@/lib/http/api";
import { ServiceUnavailable } from "@/components/system/service-unavailable";
import { BillingExports } from "@/components/settings/billing-exports";

export const dynamic = "force-dynamic";
type PageContext = { params: Promise<{ workspaceId: string }> };

export default async function BillingExportsPage(context: PageContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch { return <ServiceUnavailable title="Sign-in service temporarily unavailable" detail="Try again shortly." />; }
  if (!actor) redirect("/sign-in");
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) notFound();
  try {
    const rows = await queryRows<{ entry: unknown }>("web",
      "select private.get_entry($1::uuid,$2::uuid) as entry", [actor, workspaceId]);
    const entry = WorkspaceEntryV1.safeParse(rows[0]?.entry);
    if (!entry.success) return <ServiceUnavailable title="Workspace service returned an invalid response" />;
    return <BillingExports workspaceId={entry.data.workspaceId} workspaceLabel={entry.data.workspaceLabel} />;
  } catch (error) {
    if (error instanceof Error && error.message.includes("NOT_FOUND")) notFound();
    return <ServiceUnavailable title="Workspace service temporarily unavailable" />;
  }
}
