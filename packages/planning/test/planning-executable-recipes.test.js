import assert from "node:assert/strict";
import test from "node:test";
import {
  digestRecipeCatalogV1,
  validateRecipeCatalogV1,
} from "../src/planning.ts";

const limits = {
  maxMaterializedBytes: 16_384,
  maxOutputTokens: 512,
  maxDispatches: 1,
  maxAttempts: 1,
  maxWallMs: 30_000,
};

function catalogFor(step) {
  const body = {
    schemaVersion: 1,
    revision: "catalog.1",
    recipes: [
      {
        id: "recipe.simple",
        revision: "v1",
        state: "approved",
        priority: 0,
        modes: ["work"],
        lanes: ["noitra"],
        strategies: ["direct"],
        steps: [step],
      },
    ],
  };
  return { ...body, digest: digestRecipeCatalogV1(body) };
}

function step(kind, extra = {}) {
  return {
    id: `step.${kind}`,
    kind,
    outputSchemaRefs: ["schema.answer.v1"],
    maxLimits: limits,
    crossObjectiveAssembly: false,
    ...extra,
  };
}

test("accepts recipe steps with registered model and local handlers", () => {
  assert.ok(validateRecipeCatalogV1(catalogFor(step("generate"))));
  assert.ok(
    validateRecipeCatalogV1(
      catalogFor(
        step("assemble", {
          localOperation: {
            id: "text.concat.v1",
            revision: "1.0.0",
            ordering: "declared_edge_order",
            separator: "\n\n",
            inputMediaType: "text/plain",
            outputMediaType: "text/plain",
          },
        }),
      ),
    ),
  );
});

test("rejects node kinds without a registered serving handler", () => {
  for (const kind of [
    "read_evidence",
    "local_transform",
    "render",
    "select",
  ]) {
    assert.equal(
      validateRecipeCatalogV1(catalogFor(step(kind))),
      null,
      `${kind} must stay unavailable until its handler is implemented and qualified`,
    );
  }
});

function verificationCatalog(verificationBinding = "gate") {
  const generate = step("generate", { id: "step.generate" });
  const verify = step("verify", { id: "step.verify", outputSchemaRefs: ["schema.verdict.v1"] });
  const body = {
    schemaVersion: 1,
    revision: "catalog.1",
    recipes: [{
      id: "recipe.verified",
      revision: "v1",
      state: "approved",
      priority: 0,
      modes: ["work"],
      lanes: ["noitra"],
      strategies: ["direct"],
      steps: [generate, verify],
      templates: [{
        id: "template.verified",
        revision: "v1",
        strategy: "direct",
        nodes: [
          { key: "generate", stepId: generate.id, binding: "objective", sourceBindings: ["task"],
            dependsOnKeys: [], outputs: [{ port: "answer", schemaRef: "schema.answer.v1" }],
            capabilityRequirementIds: [], limits, finalOutputPort: "answer", required: true },
          { key: "verify", stepId: verify.id, binding: verificationBinding, sourceBindings: [],
            dependsOnKeys: [], outputs: [{ port: "verdict", schemaRef: "schema.verdict.v1" }],
            capabilityRequirementIds: [], limits, required: true },
        ],
      }],
    }],
  };
  return { ...body, digest: digestRecipeCatalogV1(body) };
}

test("admits verification only as a declarative gate node for the independent verifier", () => {
  assert.ok(validateRecipeCatalogV1(verificationCatalog()));
  assert.equal(validateRecipeCatalogV1(verificationCatalog("objective")), null);
  assert.equal(validateRecipeCatalogV1(catalogFor(step("verify"))), null,
    "verification steps must be referenced by a gate-bound plan template");
});

test("rejects assemble steps without a registered local operation", () => {
  assert.equal(validateRecipeCatalogV1(catalogFor(step("assemble"))), null);
});

function parallelCatalog(binding) {
  const body = {
    schemaVersion: 1,
    revision: "catalog.1",
    recipes: [{
      id: "recipe.parallel",
      revision: "v1",
      state: "approved",
      priority: 0,
      modes: ["work"],
      lanes: ["noitra"],
      taskFamilies: ["answer"],
      strategies: ["parallel"],
      steps: [step("generate")],
      templates: [{
        id: "template.parallel",
        revision: "v1",
        strategy: "parallel",
        nodes: [{
          key: "generate",
          stepId: "step.generate",
          binding,
          sourceBindings: ["task"],
          dependsOnKeys: [],
          outputs: [{ port: "answer", schemaRef: "schema.answer.v1" }],
          capabilityRequirementIds: [],
          limits,
          finalOutputPort: "answer",
          required: true,
        }],
      }],
    }],
  };
  return { ...body, digest: digestRecipeCatalogV1(body) };
}

test("parallel recipes require separate objective or deliverable branches", () => {
  assert.ok(validateRecipeCatalogV1(parallelCatalog("objective")));
  assert.equal(validateRecipeCatalogV1(parallelCatalog("scope")), null);
});

function sequentialCatalog(dependencies) {
  const first = step("generate", { id: "step.generate_a" });
  const second = step("generate", { id: "step.generate_b" });
  const body = {
    schemaVersion: 1,
    revision: "catalog.1",
    recipes: [{
      id: "recipe.sequential",
      revision: "v1",
      state: "approved",
      priority: 0,
      modes: ["work"],
      lanes: ["noitra"],
      taskFamilies: ["answer"],
      strategies: ["sequential"],
      steps: [first, second],
      templates: [{
        id: "template.sequential",
        revision: "v1",
        strategy: "sequential",
        nodes: [
          { key: "first", stepId: first.id, binding: "objective", sourceBindings: ["task"],
            dependsOnKeys: dependencies.first, outputs: [{ port: "answer", schemaRef: "schema.answer.v1" }],
            capabilityRequirementIds: [], limits, required: true },
          { key: "second", stepId: second.id, binding: "objective", sourceBindings: ["task"],
            dependsOnKeys: dependencies.second, outputs: [{ port: "answer", schemaRef: "schema.answer.v1" }],
            capabilityRequirementIds: [], limits, finalOutputPort: "answer", required: true },
        ],
      }],
    }],
  };
  return { ...body, digest: digestRecipeCatalogV1(body) };
}

test("accepts an acyclic sequential recipe template", () => {
  assert.ok(validateRecipeCatalogV1(sequentialCatalog({ first: [], second: ["first"] })));
});

test("rejects cycles in sequential recipe template dependencies at catalog intake", () => {
  assert.equal(validateRecipeCatalogV1(sequentialCatalog({ first: ["second"], second: ["first"] })), null);
});
