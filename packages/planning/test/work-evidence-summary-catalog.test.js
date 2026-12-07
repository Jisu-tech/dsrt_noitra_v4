import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { compilePlanningCatalogBundleV1 } from "../src/catalog-bundle.ts";
import { NoitraExtractiveAnswerJsonSchemaV1 } from "@noitra/contracts/v1";

test("evidence summary catalog compiles as a bounded, inactive candidate", async () => {
  const source = JSON.parse(await readFile(new URL("../work-evidence-summary-v1.json", import.meta.url), "utf8"));
  const result = compilePlanningCatalogBundleV1(source);
  assert.equal(result.ok, true, result.ok ? undefined : result.reason);

  const bundle = result.bundle;
  assert.equal(bundle.approval.state, "not_approved");
  assert.equal(bundle.recipes.length, 1);
  assert.equal(bundle.recipes[0].recipeId, "recipe.work-evidence-summary");
  assert.equal(bundle.recipes[0].revision, "1.2.0");
  assert.deepEqual(bundle.recipes[0].recipeBody.modes, ["war_noitra", "war_soul", "work"]);
  assert.deepEqual(bundle.recipes[0].recipeBody.lanes, ["noitra", "soul"]);
  assert.deepEqual(bundle.recipes[0].steps.map((step) => step.stepKind), ["generate", "generate", "verify"]);
  assert.equal(bundle.recipes[0].approvalState, "not_approved");
  assert.equal(bundle.recipes[0].recipeBody.steps.filter((step) => step.kind === "generate")
    .every((step) => step.maxLimits.maxDispatches === 1 && step.maxLimits.maxAttempts === 1), true);
  assert.equal(bundle.recipes[0].recipeBody.steps.find((step) => step.kind === "verify").maxLimits.maxDispatches, 0);
  const draftNode = bundle.recipes[0].templates[0].templateBody.nodes.find((node) => node.key === "draft");
  const refineNode = bundle.recipes[0].templates[0].templateBody.nodes.find((node) => node.key === "refine");
  assert.deepEqual(draftNode.dependsOnKeys, []);
  assert.deepEqual(refineNode.dependsOnKeys, ["draft"]);
  assert.equal(refineNode.finalOutputPort, "answer");
  assert.equal(refineNode.limits.maxDispatches, 1);
  const verificationNode = bundle.recipes[0].templates[0].templateBody.nodes.find((node) => node.key === "verify");
  assert.equal(verificationNode.binding, "gate");
  assert.deepEqual(verificationNode.dependsOnKeys, ["refine"]);
  assert.deepEqual(verificationNode.capabilityRequirementIds, []);
  assert.equal(bundle.recipes[0].approvalState, "not_approved",
    "receipt-binding gate does not establish task-quality verification or recipe approval");
  assert.equal(bundle.schemas.length, 2);
  assert.equal(bundle.schemas[0].schemaRef, "schema.answer.extractive.v1");
  assert.deepEqual(bundle.schemas[0].schemaBody, NoitraExtractiveAnswerJsonSchemaV1);
  assert.equal(bundle.schemas[0].schemaBody["x-noitra-output-media-type"], "application/json");
});
