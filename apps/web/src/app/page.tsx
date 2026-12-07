import Link from "next/link";
import { redirect } from "next/navigation";
import type { Route } from "next";
import { WorkspaceListV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { authenticatedActor, reportApiFailure } from "@/lib/http/api";
import { ServiceUnavailable } from "@/components/system/service-unavailable";
import { BrandLogo } from "@/components/brand/brand-logo";
import { DsrtIcon } from "@/components/icons/dsrt-icon";
import { projectExecutableWorkspaceModeList } from "@/lib/workspace-capabilities";
import { workspaceServiceError } from "@/lib/workspace-service-error";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch { return <ServiceUnavailable title="Sign-in service temporarily unavailable" detail="Your sign-in could not be checked. Your task and session data have not been changed." />; }
  if (actor) {
    let workspaceValue: unknown;
    try {
      const rows = await queryRows<{ workspaces: unknown }>("web", "select private.list_workspaces($1::uuid) as workspaces", [actor]);
      workspaceValue = rows[0]?.workspaces ?? [];
    } catch (error) {
      const requestId = reportApiFailure("workspace.list_for_home", error);
      const message = workspaceServiceError(error);
      return <SetupPage {...message} requestId={requestId} />;
    }
    const projection = WorkspaceListV1.safeParse({ schemaVersion: 1, workspaces: workspaceValue });
    if (!projection.success) {
      const error = new Error("WORKSPACE_LIST_CONTRACT_INVALID");
      const requestId = reportApiFailure("workspace.list_contract", error);
      return <SetupPage title="Workspace service returned invalid data" detail="The database response did not match the application contract." requestId={requestId} />;
    }
    const parsed = WorkspaceListV1.safeParse({ ...projection.data,
      workspaces: projectExecutableWorkspaceModeList(projection.data.workspaces) });
    if (!parsed.success) {
      const error = new Error("WORKSPACE_LIST_PROJECTION_INVALID");
      const requestId = reportApiFailure("workspace.list_projection", error);
      return <SetupPage title="Workspace service returned invalid data" detail="The database response did not match the application contract." requestId={requestId} />;
    }
    if (parsed.data.workspaces.length === 1) redirect(`/workspaces/${parsed.data.workspaces[0]!.workspaceId}`);
    if (parsed.data.workspaces.length > 1) redirect("/choose-workspace");
    redirect("/onboarding/workspace" as Route);
  }

  return (
    <main className="page-shell">
      <aside className="sidebar" aria-label="Main navigation"><Link className="brand" href="/"><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link><div className="side-label">WORKSPACE</div><div className="nav-item active"><DsrtIcon name="work" size={20}/><span>Work</span></div><div className="nav-item disabled"><DsrtIcon name="war" size={20}/><span>War</span></div><div className="sidebar-spacer"/><div className="workspace-status"><div><strong>DSRT AI</strong><small>Sign in to continue</small></div></div></aside>
      <section className="main-panel"><header className="topbar"><div className="breadcrumb">Workspace <span>/</span> Work</div><Link className="profile-button" href="/sign-in">Sign in</Link></header><div className="welcome-wrap"><div className="welcome-brand"><BrandLogo size="large" /></div><p className="eyebrow">DSRT AI · NOITRA N4</p><h1>What are we working on?</h1><p className="intro">A clear space for complex work. Noitra will show what it can verify, what it used, and what it cost.</p><div className="setup-note"><DsrtIcon name="info" size={16} className="setup-icon"/><p><strong>New to Noitra?</strong> <Link href={"/create-account" as Route}>Create an account</Link> and then set up your workspace. Provider model execution is currently unavailable while its safety and runtime qualification gates are completed.</p></div><div className="principles"><div><DsrtIcon name="activity" size={18}/><span>Clear progress</span></div><div><DsrtIcon name="verified" size={18}/><span>Verified outcomes</span></div><div><DsrtIcon name="usage" size={18}/><span>Honest cost records</span></div></div></div><footer className="footer-note">Progress and results reflect verified system events.</footer></section>
    </main>
  );
}

function SetupPage({ title, detail, requestId }: { title: string; detail: string; requestId?: string }) {
  return <main className="auth-page"><Link className="brand auth-brand" href="/"><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link><section className="auth-card"><p className="eyebrow">DSRT AI · NOITRA N4</p><h1>{title}</h1><p className="intro">{detail}</p>{requestId && <p className="auth-footnote">Reference: {requestId}</p>}<Link className="auth-submit link-button" href="/">Retry workspace connection</Link><p className="auth-footnote"><Link href="/sign-in">Back to sign in</Link></p></section></main>;
}

