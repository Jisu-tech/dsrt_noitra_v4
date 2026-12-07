import { canonicalJson, digestJson } from "@noitra/admission";
import { z } from "zod";
import {
  RecipeCatalogV1,
  validateRecipeCatalogV1,
  type RecipeCatalog,
  type RecipeGraphTemplate,
  type TrustedRecipeStep,
} from "./planning.js";

const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const SchemaBody = z.record(z.string(), z.unknown());
const SchemaRevisionV1 = z.strictObject({
  schemaRef: Identifier,
  revision: Identifier,
  body: SchemaBody,
});

/**
 * Offline source format for a reviewed planning catalog. This format describes
 * candidate content only; it carries no approval, activation, or database IDs.
 */
export const PlanningCatalogBundleInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  catalog: RecipeCatalogV1,
  schemas: z.array(SchemaRevisionV1).max(512),
});

export type PlanningCatalogBundleInput = z.infer<typeof PlanningCatalogBundleInputV1>;

export type PlanningCatalogBundleError =
  | "BUNDLE_INVALID"
  | "CATALOG_INVALID"
  | "SCHEMA_SET_INVALID"
  | "SCHEMA_REFERENCE_MISSING"
  | "SCHEMA_UNUSED"
  | "SCHEMA_BODY_TOO_LARGE"
  | "CATALOG_BODY_TOO_LARGE"
  | "RECIPE_BODY_TOO_LARGE"
  | "STEP_BODY_TOO_LARGE"
  | "TEMPLATE_BODY_TOO_LARGE"
  | "STEP_PORT_MAPPING_CONFLICT";

export type CompiledPlanningCatalogBundle = {
  schemaVersion: 1;
  catalog: {
    revision: string;
    digest: string;
    manifestSchemaVersion: 1;
    manifest: Omit<RecipeCatalog, "digest">;
    canonicalBody: string;
    sizeBytes: number;
  };
  schemas: Array<{
    schemaRef: string;
    revision: string;
    digest: string;
    approvalState: "not_approved";
    schemaBody: Record<string, unknown>;
    canonicalBody: string;
    sizeBytes: number;
  }>;
  recipes: Array<{
    recipeId: string;
    revision: string;
    digest: string;
    approvalState: "not_approved";
    recipeBody: RecipeCatalog["recipes"][number];
    canonicalBody: string;
    sizeBytes: number;
    steps: Array<{
      stepRef: string;
      stepKind: TrustedRecipeStep["kind"];
      stepDigest: string;
      stepBody: TrustedRecipeStep;
      canonicalBody: string;
      sizeBytes: number;
      outputSchemaRefs: string[];
      outputPorts: Array<{ port: string; schemaRef: string }>;
    }>;
    templates: Array<{
      templateId: string;
      revision: string;
      digest: string;
      approvalState: "not_approved";
      templateBody: RecipeGraphTemplate;
      canonicalBody: string;
      sizeBytes: number;
    }>;
  }>;
  approval: {
    state: "not_approved";
    note: "Compilation validates content and references only; approval and activation require a separate authorized review.";
  };
};

export type CompilePlanningCatalogBundleResult =
  | { ok: true; bundle: CompiledPlanningCatalogBundle }
  | { ok: false; reason: PlanningCatalogBundleError };

const utf8Size = (value: string) => new TextEncoder().encode(value).byteLength;

/** Compile only explicitly authored catalog content; never infer or approve recipes. */
export function compilePlanningCatalogBundleV1(value: unknown): CompilePlanningCatalogBundleResult {
  const parsed = PlanningCatalogBundleInputV1.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "BUNDLE_INVALID" };

  const catalog = validateRecipeCatalogV1(parsed.data.catalog);
  if (!catalog) return { ok: false, reason: "CATALOG_INVALID" };

  const schemaKeys = parsed.data.schemas.map((schema) => schema.schemaRef);
  if (new Set(schemaKeys).size !== schemaKeys.length || schemaKeys.some((ref, index) => index > 0 && schemaKeys[index - 1]! >= ref)) {
    return { ok: false, reason: "SCHEMA_SET_INVALID" };
  }

  const usedSchemas = new Set<string>();
  const outputPortsByRecipeStep = new Map<string, Map<string, string>>();
  for (const recipe of catalog.recipes) {
    const recipeBody = canonicalJson(recipe);
    if (utf8Size(recipeBody) > 65_536) return { ok: false, reason: "RECIPE_BODY_TOO_LARGE" };
    for (const step of recipe.steps) {
      const stepBody = canonicalJson(step);
      if (utf8Size(stepBody) > 16_384) return { ok: false, reason: "STEP_BODY_TOO_LARGE" };
      for (const schemaRef of step.outputSchemaRefs) usedSchemas.add(schemaRef);
    }
    for (const template of recipe.templates ?? []) {
      const templateBody = canonicalJson(template);
      if (utf8Size(templateBody) > 65_536) return { ok: false, reason: "TEMPLATE_BODY_TOO_LARGE" };
      for (const node of template.nodes) {
        for (const output of node.outputs) {
          usedSchemas.add(output.schemaRef);
          const stepKey = `${recipe.id}@${recipe.revision}\u0000${node.stepId}`;
          const outputPorts = outputPortsByRecipeStep.get(stepKey) ?? new Map<string, string>();
          const prior = outputPorts.get(output.port);
          if (prior !== undefined && prior !== output.schemaRef) {
            return { ok: false, reason: "STEP_PORT_MAPPING_CONFLICT" };
          }
          outputPorts.set(output.port, output.schemaRef);
          outputPortsByRecipeStep.set(stepKey, outputPorts);
        }
      }
    }
  }

  const declaredSchemas = new Set(schemaKeys);
  if ([...usedSchemas].some((ref) => !declaredSchemas.has(ref))) {
    return { ok: false, reason: "SCHEMA_REFERENCE_MISSING" };
  }
  if (schemaKeys.some((ref) => !usedSchemas.has(ref))) {
    return { ok: false, reason: "SCHEMA_UNUSED" };
  }

  const schemas: CompiledPlanningCatalogBundle["schemas"] = [];
  for (const schema of parsed.data.schemas) {
    const body = canonicalJson(schema.body);
    if (utf8Size(body) > 32_768) return { ok: false, reason: "SCHEMA_BODY_TOO_LARGE" };
    schemas.push({
      schemaRef: schema.schemaRef,
      revision: schema.revision,
      digest: digestJson(schema.body),
      approvalState: "not_approved",
      schemaBody: schema.body,
      canonicalBody: body,
      sizeBytes: utf8Size(body),
    });
  }

  const manifest = {
    schemaVersion: catalog.schemaVersion,
    revision: catalog.revision,
    recipes: catalog.recipes,
  } satisfies Omit<RecipeCatalog, "digest">;
  const canonicalManifest = canonicalJson(manifest);
  if (utf8Size(canonicalManifest) > 65_536) return { ok: false, reason: "CATALOG_BODY_TOO_LARGE" };

  const recipes: CompiledPlanningCatalogBundle["recipes"] = catalog.recipes.map((recipe) => {
    const recipeBody = canonicalJson(recipe);
    const steps: CompiledPlanningCatalogBundle["recipes"][number]["steps"] = recipe.steps.map((step) => {
      const canonicalBody = canonicalJson(step);
      const stepKey = `${recipe.id}@${recipe.revision}\u0000${step.id}`;
      const outputPorts = [...(outputPortsByRecipeStep.get(stepKey)?.entries() ?? [])]
        .map(([port, schemaRef]) => ({ port, schemaRef }))
        .sort((a, b) => a.port < b.port ? -1 : a.port > b.port ? 1 : 0);
      return {
        stepRef: step.id,
        stepKind: step.kind,
        stepDigest: digestJson(step),
        stepBody: step,
        canonicalBody,
        sizeBytes: utf8Size(canonicalBody),
        outputSchemaRefs: step.outputSchemaRefs,
        outputPorts,
      };
    });
    const templates: CompiledPlanningCatalogBundle["recipes"][number]["templates"] = (recipe.templates ?? []).map((template) => {
      const canonicalBody = canonicalJson(template);
      return {
        templateId: template.id,
        revision: template.revision,
        digest: digestJson(template),
        approvalState: "not_approved",
        templateBody: template,
        canonicalBody,
        sizeBytes: utf8Size(canonicalBody),
      };
    });
    return {
      recipeId: recipe.id,
      revision: recipe.revision,
      digest: digestJson(recipe),
      approvalState: "not_approved",
      recipeBody: recipe,
      canonicalBody: recipeBody,
      sizeBytes: utf8Size(recipeBody),
      steps,
      templates,
    };
  });

  return {
    ok: true,
    bundle: {
      schemaVersion: 1,
      catalog: {
        revision: catalog.revision,
        digest: catalog.digest,
        manifestSchemaVersion: catalog.schemaVersion,
        manifest,
        canonicalBody: canonicalManifest,
        sizeBytes: utf8Size(canonicalManifest),
      },
      schemas,
      recipes,
      approval: {
        state: "not_approved",
        note: "Compilation validates content and references only; approval and activation require a separate authorized review.",
      },
    },
  };
}
