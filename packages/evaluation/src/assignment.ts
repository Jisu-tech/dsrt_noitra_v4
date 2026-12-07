import { createHmac, randomBytes } from "node:crypto";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  EvaluationAssignmentInputV1,
  EvaluationAssignmentMaterializationV1,
  type EvaluationAssignmentInput,
  type EvaluationAssignmentMaterialization,
} from "@noitra/contracts/v1";

const COMMITMENT_DOMAIN = "DSRT-NOITRA-N4-N4-16-SEED-COMMITMENT-V1";
const ASSIGNMENT_DOMAIN = "DSRT-NOITRA-N4-N4-16-ASSIGNMENT-V1";

function hmacHex(seed: Uint8Array, domain: string, ...parts: string[]): string {
  const mac = createHmac("sha256", seed);
  for (const part of [domain, ...parts]) {
    const bytes = Buffer.from(part, "utf8");
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.byteLength);
    mac.update(length);
    mac.update(bytes);
  }
  return mac.digest("hex");
}

function balancedLatinSquare(size: number): number[][] {
  const first: number[] = [0];
  for (let low = 1, high = size - 1; low <= high; low += 1, high -= 1) {
    first.push(low);
    if (low !== high) first.push(high);
  }
  const forward = Array.from({ length: size }, (_, shift) =>
    first.map((value) => (value + shift) % size));
  const rows = size % 2 === 0
    ? forward
    : [...forward, ...forward.map((row) => [...row].reverse())];

  // Guard the design invariant here so a future edit cannot silently weaken balance.
  const expected = size % 2 === 0 ? 1 : 2;
  const positions = Array.from({ length: size }, () => Array<number>(size).fill(0));
  const transitions = Array.from({ length: size }, () => Array<number>(size).fill(0));
  for (const row of rows) {
    for (let position = 0; position < size; position += 1) positions[row[position]!]![position]! += 1;
    for (let position = 0; position + 1 < size; position += 1) {
      transitions[row[position]!]![row[position + 1]!]! += 1;
    }
  }
  if (positions.some((row) => row.some((count) => count !== expected))) {
    throw new Error("LATIN_SQUARE_POSITION_BALANCE_INVALID");
  }
  for (let from = 0; from < size; from += 1) {
    for (let to = 0; to < size; to += 1) {
      if (from !== to && transitions[from]![to] !== expected) {
        throw new Error("LATIN_SQUARE_CARRYOVER_BALANCE_INVALID");
      }
    }
  }
  return rows;
}

function compareBySecretRank(seed: Uint8Array, domain: string, studyId: string, stratumId: string, left: string, right: string): number {
  const leftRank = hmacHex(seed, ASSIGNMENT_DOMAIN, domain, studyId, stratumId, left);
  const rightRank = hmacHex(seed, ASSIGNMENT_DOMAIN, domain, studyId, stratumId, right);
  return leftRank < rightRank ? -1 : leftRank > rightRank ? 1 : left < right ? -1 : left > right ? 1 : 0;
}

function validSeed(seed: Uint8Array): boolean {
  return seed instanceof Uint8Array && seed.byteLength >= 32 && seed.byteLength <= 1024;
}

/** Generate a fresh 256-bit seed. Callers must persist it only in an approved secret store. */
export function createEvaluationAssignmentSeedV1(): Uint8Array {
  return randomBytes(32);
}

/**
 * Materialize all matched unit assignments before any arm executes. The seed is never included
 * in the result; retain it in an approved secret store for independent post-study replay.
 */
export function materializeEvaluationAssignmentsV1(
  inputValue: unknown,
  secretSeed: Uint8Array,
): EvaluationAssignmentMaterialization | null {
  const parsed = EvaluationAssignmentInputV1.safeParse(inputValue);
  if (!parsed.success || !validSeed(secretSeed)) return null;
  const input: EvaluationAssignmentInput = parsed.data;
  const arms = [...input.armIds].sort();
  const units = [...input.units].sort((a, b) => a.unitId.localeCompare(b.unitId));
  if (new Set(arms).size !== arms.length
    || new Set(units.map((unit) => unit.unitId)).size !== units.length
    || new Set(units.map((unit) => `${unit.taskRevisionId}\u0000${unit.replicateOrdinal}\u0000${unit.scenarioRevisionId}`)).size !== units.length) return null;

  const grouped = new Map<string, typeof units>();
  for (const unit of units) grouped.set(unit.stratumId, [...(grouped.get(unit.stratumId) ?? []), unit]);
  const baseRows = balancedLatinSquare(arms.length);
  const rowsPerBlock = baseRows.length;
  const assignments: EvaluationAssignmentMaterialization["assignments"] = [];

  for (const stratumId of [...grouped.keys()].sort()) {
    const stratumUnits = grouped.get(stratumId)!;
    if (stratumUnits.length % rowsPerBlock !== 0) return null;
    const armPermutation = [...arms].sort((a, b) => compareBySecretRank(secretSeed, "arm-permutation", input.studyId, stratumId, a, b));
    const startOrderedUnits = [...stratumUnits].sort((a, b) => compareBySecretRank(secretSeed, "unit-start-order", input.studyId, stratumId, a.unitId, b.unitId));
    const assignmentUnits = [...stratumUnits].sort((a, b) => compareBySecretRank(secretSeed, "unit-sequence-assignment", input.studyId, stratumId, a.unitId, b.unitId));
    const rowOrders = Array.from({ length: assignmentUnits.length / rowsPerBlock }, (_, blockIndex) =>
      [...baseRows.keys()].sort((a, b) => compareBySecretRank(
        secretSeed,
        `latin-row-block-${blockIndex}`,
        input.studyId,
        stratumId,
        String(a),
        String(b),
      )));
    const rowByUnit = new Map<string, number>();
    for (let index = 0; index < assignmentUnits.length; index += 1) {
      const blockIndex = Math.floor(index / rowsPerBlock);
      const positionInBlock = index % rowsPerBlock;
      const rowIndex = rowOrders[blockIndex]![positionInBlock]!;
      rowByUnit.set(assignmentUnits[index]!.unitId, rowIndex + blockIndex * rowsPerBlock);
    }
    for (let index = 0; index < startOrderedUnits.length; index += 1) {
      const unit = startOrderedUnits[index]!;
      const sequenceOrdinal = rowByUnit.get(unit.unitId)!;
      const row = baseRows[sequenceOrdinal % rowsPerBlock]!;
      assignments.push({
        unitId: unit.unitId,
        stratumId,
        sequenceOrdinal,
        startOrder: index + 1,
        armOrder: row.map((armIndex) => armPermutation[armIndex]!),
      });
    }
  }
  assignments.sort((a, b) => a.stratumId.localeCompare(b.stratumId) || a.startOrder - b.startOrder);

  const body = {
    schemaVersion: 1 as const,
    studyId: input.studyId,
    assignmentMethod: "balanced_latin_square_v1" as const,
    inputDigest: digestJson({ ...input, armIds: arms, units }),
    seedCommitment: hmacHex(secretSeed, COMMITMENT_DOMAIN, input.studyId),
    assignments,
  };
  const materialization = { ...body, digest: digestJson(body) };
  return EvaluationAssignmentMaterializationV1.safeParse(materialization).success ? materialization : null;
}

/** Recompute the exact assignment bytes from the preregistered input and revealed seed. */
export function verifyEvaluationAssignmentsV1(
  input: unknown,
  materialization: unknown,
  revealedSeed: Uint8Array,
): boolean {
  const stored = EvaluationAssignmentMaterializationV1.safeParse(materialization);
  if (!stored.success) return false;
  const replayed = materializeEvaluationAssignmentsV1(input, revealedSeed);
  return replayed !== null && canonicalJson(replayed) === canonicalJson(stored.data);
}
