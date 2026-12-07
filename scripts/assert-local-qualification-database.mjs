import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);

/** Fail closed unless the target is the named Supabase qualification project and any published DB port binds to a numeric loopback address. */
export async function assertLocalQualificationDatabase(projectId) {
  if (typeof projectId !== "string" || !/^[a-z0-9-]{1,64}$/u.test(projectId)) {
    throw new Error("QUALIFICATION_PROJECT_ID_INVALID");
  }

  const container = `supabase_db_${projectId}`;
  const { stdout: label } = await execFileAsync("docker", [
    "inspect",
    "--format",
    '{{ index .Config.Labels "com.supabase.cli.project" }}',
    container,
  ], { windowsHide: true, maxBuffer: 4096 });
  if (label.trim() !== projectId) throw new Error("QUALIFICATION_CONTAINER_PROJECT_MISMATCH");

  const { stdout: rawBindings } = await execFileAsync("docker", [
    "inspect",
    "--format",
    "{{json .HostConfig.PortBindings}}",
    container,
  ], { windowsHide: true, maxBuffer: 4096 });

  let bindings;
  try {
    bindings = JSON.parse(rawBindings.trim());
  } catch {
    throw new Error("QUALIFICATION_CONTAINER_PORT_BINDING_INVALID");
  }
  if (bindings === null) return container;
  if (typeof bindings !== "object" || Array.isArray(bindings)) {
    throw new Error("QUALIFICATION_CONTAINER_PORT_BINDING_INVALID");
  }

  for (const hostBindings of Object.values(bindings)) {
    if (!Array.isArray(hostBindings)) throw new Error("QUALIFICATION_CONTAINER_PORT_BINDING_INVALID");
    for (const binding of hostBindings) {
      if (typeof binding !== "object" || binding === null || !LOOPBACK_HOSTS.has(binding.HostIp)) {
        throw new Error("QUALIFICATION_CONTAINER_PORT_NOT_LOOPBACK");
      }
    }
  }

  return container;
}
