import { CreateAccountForm } from "./create-account-form";
import { configuredAuthAppOrigin } from "@/lib/auth-app-origin";

export const dynamic = "force-dynamic";

export default function CreateAccountPage() {
  const origin = configuredAuthAppOrigin(process.env.APP_ORIGIN);
  return <CreateAccountForm authOrigin={origin?.origin ?? null} />;
}
