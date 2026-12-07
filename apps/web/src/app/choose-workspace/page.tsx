import Link from "next/link";
import type { Route } from "next";
import { redirect } from "next/navigation";
import { WorkspaceListV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { authenticatedActor, reportApiFailure } from "@/lib/http/api";
import { ServiceUnavailable } from "@/components/system/service-unavailable";
import { BrandLogo } from "@/components/brand/brand-logo";
import { projectExecutableWorkspaceModeList } from "@/lib/workspace-capabilities";
import { workspaceServiceError } from "@/lib/workspace-service-error";

export const dynamic = "force-dynamic";

export default async function ChooseWorkspacePage() {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch { return <ServiceUnavailable title="Sign-in service temporarily unavailable" detail="Your sign-in could not be checked. Try again shortly." />; }
  if (!actor) redirect("/sign-in");
  let rows: Array<{ workspaces: unknown }>;
  try { rows = await queryRows<{ workspaces: unknown }>("web", "select private.list_workspaces($1::uuid) as workspaces", [actor]); }
  catch (error) {
    const requestId = reportApiFailure("workspace.list_for_choice", error);
    const message = workspaceServiceError(error);
    return <ServiceUnavailable {...message} detail={`${message.detail} Reference: ${requestId}`} />;
  }
  const projection = WorkspaceListV1.safeParse({ schemaVersion: 1, workspaces: rows[0]?.workspaces ?? [] });
  if (!projection.success) return <main className="auth-page"><section className="auth-card"><h1>Workspace service unavailable</h1><p>Try again shortly.</p></section></main>;
  const parsed = WorkspaceListV1.safeParse({ ...projection.data,
    workspaces: projectExecutableWorkspaceModeList(projection.data.workspaces) });
  if (!parsed.success) return <main className="auth-page"><section className="auth-card"><h1>Workspace service unavailable</h1><p>Try again shortly.</p></section></main>;
  if (parsed.data.workspaces.length === 1) redirect(`/workspaces/${parsed.data.workspaces[0]!.workspaceId}`);
  return <main className="auth-page"><Link className="brand auth-brand" href="/"><BrandLogo /><span className="brand-name">NOITRA <small>N4</small></span></Link><section className="auth-card"><p className="eyebrow">DSRT AI · NOITRA N4</p><h1>Choose a workspace</h1>{parsed.data.workspaces.length===0?<p className="intro">No workspace has been assigned to this account yet. <Link href={"/onboarding/workspace" as Route}>Create one</Link></p>:<ul className="workspace-list">{parsed.data.workspaces.map((item)=><li key={item.workspaceId}><Link href={`/workspaces/${item.workspaceId}`}>{item.workspaceLabel}<span aria-hidden="true">→</span></Link></li>)}</ul>}</section></main>;
}
