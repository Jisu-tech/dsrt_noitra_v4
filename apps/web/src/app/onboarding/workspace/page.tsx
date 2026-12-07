import Link from "next/link";
import { redirect } from "next/navigation";
import { authenticatedActor, reportApiFailure } from "@/lib/http/api";
import { queryRows } from "@noitra/persistence";
import { CreateWorkspaceForm } from "@/components/workspace/create-workspace-form";
import { BrandLogo } from "@/components/brand/brand-logo";
import { ServiceUnavailable } from "@/components/system/service-unavailable";
import { webRuntimeConfig } from "@noitra/runtime-config";
import { workspaceServiceError } from "@/lib/workspace-service-error";

export const dynamic = "force-dynamic";

export default async function CreateWorkspacePage() {
  const liveProfile = webRuntimeConfig(process.env).NOITRA_PRODUCT_PROFILE === "live";
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch { return <ServiceUnavailable title="Account setup is temporarily unavailable" detail="We could not verify your sign-in. Try again shortly." />; }
  if (!actor) redirect("/sign-in");
  let workspaces: Array<{ workspaceId?: unknown }>;
  try {
    const rows = await queryRows<{ workspaces: unknown }>("web", "select private.list_workspaces($1::uuid) as workspaces", [actor]);
    workspaces = Array.isArray(rows[0]?.workspaces) ? rows[0].workspaces as Array<{ workspaceId?: unknown }> : [];
  } catch (error) {
    const requestId = reportApiFailure("workspace.list_for_onboarding", error);
    const message = workspaceServiceError(error);
    return <ServiceUnavailable {...message} detail={`${message.detail} Reference: ${requestId}`} />;
  }
  if (workspaces.length === 1 && typeof workspaces[0]?.workspaceId === "string") redirect(`/workspaces/${workspaces[0].workspaceId}`);
  if (workspaces.length > 1) redirect("/choose-workspace");

  return <main className="auth-page">
    <Link className="brand auth-brand" href="/"><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link>
    <section className="auth-card" aria-labelledby="create-workspace-heading">
      <p className="eyebrow">DSRT AI · NOITRA N4</p>
      <h1 id="create-workspace-heading">Set up your workspace</h1>
      <p className="intro">This account has no workspace yet. Give your workspace a name to continue.</p>
      {liveProfile
        ? <div className="setup-note" role="note"><span className="setup-icon">i</span><p><strong>Workspace setup only.</strong> This creates an owner workspace for model identity review and provider-key setup. It creates no usage budget or model entitlement, and does not authorize provider calls.</p></div>
        : <div className="setup-note" role="note"><span className="setup-icon">i</span><p><strong>Fixture environment.</strong> New workspaces start with the local plumbing-only profile. This does not enable external model calls or spend provider credits.</p></div>}
      <CreateWorkspaceForm />
    </section>
  </main>;
}
