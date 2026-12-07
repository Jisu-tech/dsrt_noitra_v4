import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  ExecutionProviderObservationMetadataBodyV1,
  ExecutionProviderObservationMetadataV1,
  ExecutionProviderObservationV1,
  type ExecutionProviderObservationMetadata,
} from "@noitra/contracts/v1";

/** Convert provider frames into bounded telemetry without persisting response text or provider request IDs. */
export function sealExecutionProviderObservationMetadataV1(value: unknown): ExecutionProviderObservationMetadata | null {
  const observation = ExecutionProviderObservationV1.safeParse(value);
  if (!observation.success) return null;
  const frame = observation.data.frame;
  let metadataFrame: ExecutionProviderObservationMetadata["frame"];
  switch (frame.kind) {
    case "opened": metadataFrame = { kind: "opened", observedModelDigest: modelDigest(frame.observedModel) }; break;
    case "delta": metadataFrame = { kind: "delta", itemId: frame.itemId, index: frame.index,
      textByteLength: new TextEncoder().encode(frame.text).byteLength }; break;
    case "usage": metadataFrame = { kind: "usage", categories: frame.categories, aggregation: frame.aggregation }; break;
    case "terminal": metadataFrame = { kind: "terminal", finish: frame.finish, observedModelDigest: modelDigest(frame.observedModel) }; break;
    case "fault": metadataFrame = { kind: "fault", code: frame.code, retryClass: frame.retryClass }; break;
  }
  const body = ExecutionProviderObservationMetadataBodyV1.safeParse({
    schemaVersion: 1,
    attemptId: observation.data.attemptId,
    sequence: observation.data.sequence,
    observedAtUtc: observation.data.observedAtUtc,
    frame: metadataFrame,
  });
  if (!body.success) return null;
  return { ...body.data, digest: digestJson(body.data) };
}

export function verifyExecutionProviderObservationMetadataV1(value: unknown): ExecutionProviderObservationMetadata | null {
  const receipt = ExecutionProviderObservationMetadataV1.safeParse(value);
  if (!receipt.success) return null;
  const { digest, ...body } = receipt.data;
  return digestJson(body) === digest ? receipt.data : null;
}

function modelDigest(model: string | undefined): string | null {
  return model === undefined ? null : createHash("sha256").update(model, "utf8").digest("hex");
}
