import { digestJson } from "@noitra/admission";
import {
  EvaluationGatePolicyRevisionV1,
  EvaluationPredicateConfigV1,
} from "@noitra/contracts/v1";
import { verifyEvaluationGatePolicyV1 } from "./gate-policy.js";
import { z } from "zod";

const ReadPolicyResultV1 = z.strictObject({
  schemaVersion: z.literal(1),
  evaluationPolicyRevision: z.string().min(1).max(128),
  rubricDigest: z.string().regex(/^[0-9a-f]{64}$/),
  policyDigest: z.string().regex(/^[0-9a-f]{64}$/),
  policyBody: z.unknown(),
  checkedAtUtc: z.iso.datetime(),
});

const ConfigReadV1 = z.strictObject({
  schemaVersion: z.literal(1),
  configs: z.array(z.strictObject({
    configDigest: z.string().regex(/^[0-9a-f]{64}$/),
    predicateKind: z.enum(["exact_equality", "coverage_set", "calculation_interval", "bounded_count", "source_span_linkage"]),
    predicateRevision: z.string().min(1).max(128),
    configBody: EvaluationPredicateConfigV1,
  })).max(256),
  checkedAtUtc: z.iso.datetime(),
});

export type EvaluationGatePolicyAuthorityQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ policy?: unknown }> }>;

export type EvaluationPredicateConfigAuthorityQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ configs?: unknown }> }>;

export type ReadEvaluationGatePolicyResultV1 =
  | { ok: false; reason: "REQUEST_INVALID" | "POLICY_UNAVAILABLE" | "POLICY_INVALID" }
  | { ok: true; policy: z.infer<typeof EvaluationGatePolicyRevisionV1>; checkedAtUtc: string };

export type ReadEvaluationPredicateConfigsResultV1 =
  | { ok: false; reason: "REQUEST_INVALID" | "CONFIG_SET_UNAVAILABLE" | "CONFIG_SET_INVALID" }
  | { ok: true; configs: Map<string, z.infer<typeof EvaluationPredicateConfigV1>>; checkedAtUtc: string };

/** Read and independently digest-check the exact immutable policy used for assessment. */
export async function readRegisteredEvaluationGatePolicyV1(input: {
  query: EvaluationGatePolicyAuthorityQueryV1;
  evaluationPolicyRevision: string;
  rubricDigest: string;
}): Promise<ReadEvaluationGatePolicyResultV1> {
  const revision = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).safeParse(input.evaluationPolicyRevision);
  const rubric = z.string().regex(/^[0-9a-f]{64}$/).safeParse(input.rubricDigest);
  if (!revision.success || !rubric.success) return { ok: false, reason: "REQUEST_INVALID" };

  const result = await input.query(
    "select private.read_evaluation_gate_policy($1::text,$2::text) as policy",
    [revision.data, rubric.data],
  );
  const row = ReadPolicyResultV1.safeParse(result.rows[0]?.policy);
  if (!row.success) return { ok: false, reason: "POLICY_UNAVAILABLE" };
  if (row.data.evaluationPolicyRevision !== revision.data || row.data.rubricDigest !== rubric.data) {
    return { ok: false, reason: "POLICY_INVALID" };
  }

  const policyBody = z.record(z.string(), z.unknown()).safeParse(row.data.policyBody);
  if (!policyBody.success) return { ok: false, reason: "POLICY_INVALID" };
  const policy = verifyEvaluationGatePolicyV1({ ...policyBody.data, digest: row.data.policyDigest });
  if (!policy || policy.evaluationPolicyRevision !== revision.data || policy.rubricDigest !== rubric.data) {
    return { ok: false, reason: "POLICY_INVALID" };
  }
  return { ok: true, policy, checkedAtUtc: row.data.checkedAtUtc };
}

/** Read a complete policy-pinned config set and verify every returned content digest. */
export async function readRegisteredEvaluationPredicateConfigsV1(input: {
  query: EvaluationPredicateConfigAuthorityQueryV1;
  configDigests: string[];
}): Promise<ReadEvaluationPredicateConfigsResultV1> {
  const request = z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(256)
    .refine((items) => new Set(items).size === items.length
      && items.every((item, index) => index === 0 || items[index - 1]! < item))
    .safeParse(input.configDigests);
  if (!request.success) return { ok: false, reason: "REQUEST_INVALID" };

  const result = await input.query(
    "select private.read_evaluation_predicate_configs_v1($1::text[]) as configs",
    [request.data],
  );
  const configs = ConfigReadV1.safeParse(result.rows[0]?.configs);
  if (!configs.success) return { ok: false, reason: "CONFIG_SET_UNAVAILABLE" };
  if (configs.data.configs.length !== request.data.length
    || configs.data.configs.some((config, index) => config.configDigest !== request.data[index]
      || config.configBody.kind !== config.predicateKind
      || config.configBody.predicateRevision !== config.predicateRevision
      || digestJson(config.configBody) !== config.configDigest)) {
    return { ok: false, reason: "CONFIG_SET_INVALID" };
  }
  return { ok: true, configs: new Map(configs.data.configs.map((config) => [config.configDigest, config.configBody])),
    checkedAtUtc: configs.data.checkedAtUtc };
}
