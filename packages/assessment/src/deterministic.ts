import { createHash } from "node:crypto";
import { z } from "zod";
import { digestJson } from "@noitra/admission";
import { createAssessmentV1 } from "./index.js";
import { SealedIntakeV1, type AssessmentBodyV1, type ConstraintValueV1 as ConstraintValue } from "@noitra/contracts/v1";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const TaskText = z.string().min(1).refine((value) => new TextEncoder().encode(value).byteLength <= 16_384);

function supportsPromptTextAttachments(intake: z.infer<typeof SealedIntakeV1>): boolean {
  return intake.body.attachments.every((attachment) =>
    (attachment.detectedMediaType === "text/plain" || attachment.detectedMediaType === "text/markdown")
    && attachment.representations.length > 0
    && attachment.representations.every((representation) => representation.kind === "text"
      && representation.locatorKind === "line" && representation.normalizerRevision === "n4-02-text-1"));
}

export const DeterministicAssessmentInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  intake: SealedIntakeV1,
  lane: z.enum(["soul", "noitra"]),
  policyRevision: Id,
  taxonomyRevision: Id,
  rulesRevision: z.literal("assessment-en-basic-v1"),
  taskSource: z.strictObject({ id: Id, sha256: Digest, text: TaskText }),
});

export const SealedPromptAssessmentRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  intake: SealedIntakeV1,
  lane: z.enum(["soul", "noitra"]),
  policyRevision: Id,
  taxonomyRevision: Id,
  rulesRevision: z.literal("assessment-en-basic-v1"),
});

export const SealedTranscriptAssessmentRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  intake: SealedIntakeV1,
  transcriptRepresentationId: z.uuid(),
  transcriptBytes: z.custom<Uint8Array>((value) => value instanceof Uint8Array),
  lane: z.enum(["soul", "noitra"]),
  policyRevision: Id,
  taxonomyRevision: Id,
  rulesRevision: z.literal("assessment-en-basic-v1"),
});

const DETERMINISTIC_ASSESSMENT_RULES_V1 = Object.freeze({
  revision: "assessment-en-basic-v1",
  supportedLanguageProfile: "latin-english-explicit-v1",
  families: [
    { family: "summarize", pattern: /\b(summarize|summarise|summary|tl\s*;\s*dr)\b/giu },
    { family: "explain", pattern: /\b(explain|describe|what\s+does\b.{0,80}\bmean|how\s+does\b)/giu },
    { family: "compare", pattern: /\b(compare|comparison|differences?\s+between|versus|vs\.?)\b/giu },
    { family: "extract", pattern: /\b(extract|pull\s+out|list\s+all|identify\s+the)\b/giu },
    { family: "transform", pattern: /\b(translate|rewrite|reformat|paraphrase|convert\s+this)\b/giu },
    { family: "calculate", pattern: /\b(calculate|compute|solve|work\s+out)\b/giu },
    { family: "review", pattern: /\b(review|proofread|critique|edit\s+this)\b/giu },
    { family: "analyze", pattern: /\b(analy[sz]e|evaluate|assess|inspect)\b/giu },
    { family: "create", pattern: /\b(write|draft|create|make|generate|compose|design|build)\b|\bplan\s+(?:for|out|a|an|the|my|our)\b/giu },
    { family: "answer", pattern: /\b(answer|tell\s+me|give\s+me|show\s+me|provide|what\s+is|who\s+is|when\s+was|where\s+is|why\s+does|how\s+do(?:es)?)\b/giu },
  ] as const,
});

type Family = (typeof DETERMINISTIC_ASSESSMENT_RULES_V1.families)[number]["family"] | "action_request" | "unknown";
type SourceSpan = { kind: "span"; sourceId: string; sha256: string; startByte: number; endByte: number };
type Finding = { family: Family; index: number; end: number };
type ConstraintFinding = { kind: "length" | "format" | "language" | "freshness" | "scope" | "sources" | "exclusion"; value: ConstraintValue; index: number; end: number; reason: string };

function maskRange(chars: string[], start: number, end: number): void {
  for (let i = start; i < end; i += 1) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
}

function maskUntrustedInstructionRegions(text: string): string {
  const chars = text.split("");
  const maskDelimited = (open: string, close: string) => {
    let cursor = 0;
    while (cursor < text.length) {
      const start = text.indexOf(open, cursor);
      if (start < 0) break;
      const end = text.indexOf(close, start + open.length);
      if (end < 0) { maskRange(chars, start, text.length); break; }
      maskRange(chars, start, end + close.length);
      cursor = end + close.length;
    }
  };
  maskDelimited("```", "```");
  maskDelimited("~~~", "~~~");
  maskDelimited("“", "”");
  maskDelimited("‘", "’");
  maskDelimited("\"", "\"");
  for (const match of text.matchAll(/^\s*>[^\r\n]*/gm)) maskRange(chars, match.index, match.index + match[0].length);
  return chars.join("");
}

function hasNegationBefore(text: string, index: number): boolean {
  const prefix = text.slice(Math.max(0, index - 96), index);
  return /\b(?:do\s+not|don't|never|not(?!\s+only)|avoid|without)\b(?:(?![.!?;,:\r\n]|\b(?:but|instead|rather|however)\b)[\s\S]){0,96}$/i.test(prefix);
}

function byteOffset(text: string, utf16Offset: number): number {
  return new TextEncoder().encode(text.slice(0, utf16Offset)).byteLength;
}

function sourceSpan(text: string, sourceId: string, sha256: string, start: number, end: number): SourceSpan {
  return { kind: "span", sourceId, sha256, startByte: byteOffset(text, start), endByte: byteOffset(text, end) };
}

function collectFamilies(text: string, searchable: string): Finding[] {
  const found: Finding[] = [];
  for (const rule of DETERMINISTIC_ASSESSMENT_RULES_V1.families) {
    rule.pattern.lastIndex = 0;
    for (const match of searchable.matchAll(rule.pattern)) {
      const index = match.index;
      if (hasNegationBefore(text, index)) continue;
      found.push({ family: rule.family, index, end: index + match[0].length });
    }
  }
  const externalAction = /\b(?:send\s+(?:an?\s+)?(?:email|message|file|document)|submit\s+(?:this|the|my)|publish|deploy|book|purchase|pay|transfer|delete)\b/giu;
  for (const match of searchable.matchAll(externalAction)) {
    if (!hasNegationBefore(text, match.index)) found.push({ family: "action_request", index: match.index, end: match.index + match[0].length });
  }
  return found.sort((a, b) => a.index - b.index || (a.family < b.family ? -1 : a.family > b.family ? 1 : 0));
}

function explicitIndependentTaskFamilies(text: string, searchable: string, findings: Finding[]): {
  families: Family[];
  taskFindings: Finding[];
  evidence: { start: number; end: number };
} | null {
  const taskFindings = findings.filter((finding) => finding.family !== "action_request" && finding.family !== "unknown");
  const taskFamilies = [...new Set(taskFindings.map((finding) => finding.family))];
  if (taskFindings.length < 2 || taskFindings.length > 8 || taskFamilies.length < 2 || taskFamilies.length > 8
    || taskFindings.length !== taskFamilies.length || findings.some((finding) => finding.family === "action_request")) return null;
  const ordered = taskFamilies.map((family) => taskFindings.find((finding) => finding.family === family)!)
    .sort((left, right) => left.index - right.index);
  for (const marker of searchable.matchAll(/\bindependently\b/giu)) {
    if (hasNegationBefore(text, marker.index) || marker.index > ordered[0]!.index) continue;
    const taskText = searchable.slice(marker.index, ordered.at(-1)!.end);
    if (/\b(?:then|after|before|once|subsequently|thereafter)\b|\b(?:based\s+on|using)\s+(?:the\s+)?(?:first|previous|prior|above|result|output)\b/iu.test(taskText)) continue;
    const explicitlyJoined = ordered.slice(1).every((current, index) => {
      const previous = ordered[index]!;
      const connector = searchable.slice(previous.end, current.index);
      return /\b(?:and|also)\b|;/iu.test(connector);
    });
    if (explicitlyJoined) return { families: ordered.map((finding) => finding.family), taskFindings: ordered,
      evidence: { start: marker.index, end: marker.index + marker[0].length } };
  }
  return null;
}

function constraintScopeForIndependentObjectives(
  text: string,
  finding: ConstraintFinding,
  taskFindings: readonly Finding[],
  objectiveIds: readonly string[],
): string[] {
  const allObjectiveIds = [...objectiveIds];
  const sharedLanguage = text.slice(Math.max(0, finding.index - 48), Math.min(text.length, finding.end + 48));
  if (/\b(?:both|all)\s+(?:outputs?|results?|tasks?|deliverables?)\b|\b(?:outputs?|results?|tasks?|deliverables?)\s+(?:for\s+)?both\b|\bfor\s+both\b/iu.test(sharedLanguage)) {
    return allObjectiveIds;
  }
  const firstTask = taskFindings[0];
  if (!firstTask || finding.index < firstTask.index) return allObjectiveIds;
  let objectiveIndex = 0;
  for (let index = 1; index < taskFindings.length; index += 1) {
    if (finding.index < taskFindings[index]!.index) break;
    objectiveIndex = index;
  }
  const objectiveId = objectiveIds[objectiveIndex];
  return objectiveId ? [objectiveId] : allObjectiveIds;
}

function collectConstraintFindings(searchable: string): ConstraintFinding[] {
  const findings: ConstraintFinding[] = [];
  const countPattern = /\b(?:(exactly|precisely|at\s+most|no\s+more\s+than|up\s+to|at\s+least|no\s+fewer\s+than)\s+)?(\d{1,6})(?:\s*(?:-|–|to)\s*(\d{1,6}))?\s+(bullets?|bullet\s+points?|items?|words?|characters?)\b|\bbetween\s+(\d{1,6})\s+and\s+(\d{1,6})\s+(bullets?|bullet\s+points?|items?|words?|characters?)\b/giu;
  for (const match of searchable.matchAll(countPattern)) {
    if (hasNegationBefore(searchable, match.index)) continue;
    const count = Number(match[2] ?? match[5]);
    const upper = match[3] === undefined && match[6] === undefined ? undefined : Number(match[3] ?? match[6]);
    const qualifier = (match[1] ?? "").toLowerCase();
    const unitRaw = (match[4] ?? match[7] ?? "bullet").toLowerCase();
    const unit = unitRaw.startsWith("bullet") ? "bullet" : unitRaw.startsWith("word") ? "word"
      : unitRaw.startsWith("character") ? "character" : "item";
    let min: number | undefined = count;
    let max: number | undefined = count;
    if (upper !== undefined) { min = count; max = upper; }
    else if (/^(?:at\s+most|no\s+more\s+than|up\s+to)$/.test(qualifier)) { min = undefined; max = count; }
    else if (/^(?:at\s+least|no\s+fewer\s+than)$/.test(qualifier)) { min = count; max = undefined; }
    if (min !== undefined && max !== undefined && min > max) continue;
    findings.push({ kind: "length", value: { tag: "count", unit, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }), countingPolicy: `plain-${unit}-count-v1` }, index: match.index, end: match.index + match[0].length, reason: upper !== undefined ? "constraint.count_range" : qualifier ? "constraint.count_bound" : "constraint.exact_count" });
  }
  const formatPattern = /\b(?:return|respond\s+with|output\s+as|format\s+as|in)\s+(?:valid\s+)?(json|markdown|csv|xml)\b/giu;
  for (const match of searchable.matchAll(formatPattern)) {
    if (!hasNegationBefore(searchable, match.index)) findings.push({ kind: "format", value: { tag: "format", label: match[1]!.toUpperCase() }, index: match.index, end: match.index + match[0].length, reason: "constraint.output_format" });
  }
  const languagePattern = /\b(?:in|using)\s+(english|spanish|french|german|hindi|bengali|japanese|chinese|portuguese|italian)\b/giu;
  const languageTags: Record<string, string> = { english: "en", spanish: "es", french: "fr", german: "de", hindi: "hi", bengali: "bn", japanese: "ja", chinese: "zh", portuguese: "pt", italian: "it" };
  for (const match of searchable.matchAll(languagePattern)) {
    if (!hasNegationBefore(searchable, match.index)) findings.push({ kind: "language", value: { tag: "language", languageTag: languageTags[match[1]!.toLowerCase()]! }, index: match.index, end: match.index + match[0].length, reason: "constraint.output_language" });
  }
  const freshnessPattern = /\bas\s+of\s+(?:\d{4}-\d{2}-\d{2}|today|yesterday|tomorrow)\b|\b(current|latest|recent|today)\b/giu;
  for (const match of searchable.matchAll(freshnessPattern)) {
    if (!hasNegationBefore(searchable, match.index)) findings.push({ kind: "freshness", value: { tag: "freshness", relativeLiteral: match[0].trim() }, index: match.index, end: match.index + match[0].length, reason: "constraint.freshness" });
  }
  const sourcePattern = /\buse\s+only\s+(?:the\s+)?([^\r\n.!?;]{1,100})/giu;
  for (const match of searchable.matchAll(sourcePattern)) {
    if (!hasNegationBefore(searchable, match.index)) findings.push({ kind: "scope", value: { tag: "literal", text: match[0].trim() }, index: match.index, end: match.index + match[0].length, reason: "constraint.source_scope" });
  }
  const noExternalPattern = /\b(?:no|without)\s+(?:web|internet|online|external)\s+(?:sources|search|browsing)\b/giu;
  for (const match of searchable.matchAll(noExternalPattern)) {
    if (!hasNegationBefore(searchable, match.index)) findings.push({ kind: "sources", value: { tag: "sources", allowedSourceIds: [] }, index: match.index, end: match.index + match[0].length, reason: "constraint.no_external_sources" });
  }
  const noWebPattern = /\bdo\s+not\s+(?:browse|search\s+the\s+web|use\s+the\s+internet)\b/giu;
  for (const match of searchable.matchAll(noWebPattern)) {
    if (!hasNegationBefore(searchable, match.index)) findings.push({ kind: "sources", value: { tag: "sources", allowedSourceIds: [] }, index: match.index, end: match.index + match[0].length, reason: "constraint.no_external_sources" });
  }
  const exclusionPattern = /\b(?:do\s+not|don't)\s+(?:include|use|cite|mention|reveal)\s+([^\r\n.!?;]{1,100})/giu;
  for (const match of searchable.matchAll(exclusionPattern)) {
    if (!hasNegationBefore(searchable, match.index)) findings.push({ kind: "exclusion", value: { tag: "literal", text: match[0].trim() }, index: match.index, end: match.index + match[0].length, reason: "constraint.exclusion" });
  }
  return findings.sort((a, b) => a.index - b.index || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
}

function hasUnsupportedScript(text: string): boolean {
  return /[\p{Script=Arabic}\p{Script=Bengali}\p{Script=Devanagari}\p{Script=Han}\p{Script=Thai}\p{Script=Hangul}]/u.test(text);
}

function clarifyAmbiguity(id: string, category: "goal" | "constraint", reasonCode: string, span: SourceSpan, affectedObjectiveIds: string[] = ["objective.01"]) {
  return { id, category, severity: "blocking" as const, reasonCode, affectedObjectiveIds,
    alternatives: [{ id: `${id}.unknown`, label: "I’m not sure what you mean yet.", unknown: true }], evidence: [span] };
}

/** Deterministic English baseline. Unknown intent and unrecognized hard constraints fail closed. */
export function assessDeterministicTextV1(inputValue: unknown) {
  const inputResult = DeterministicAssessmentInputV1.safeParse(inputValue);
  if (!inputResult.success) return { ok: false as const, reason: "INPUT_INVALID" as const };
  const input = inputResult.data;
  const text = input.taskSource.text;
  if (createHash("sha256").update(text, "utf8").digest("hex") !== input.taskSource.sha256) return { ok: false as const, reason: "SOURCE_DIGEST_MISMATCH" as const };
  if (digestJson(input.intake.body) !== input.intake.digest) return { ok: false as const, reason: "INTAKE_DIGEST_MISMATCH" as const };
  if (input.intake.body.taskTextSource.kind === "prompt") {
    if (input.taskSource.id !== "prompt.original" || input.taskSource.text !== input.intake.body.originalText) {
      return { ok: false as const, reason: "INTAKE_SOURCE_MISMATCH" as const };
    }
  } else {
    const transcriptId = input.intake.body.taskTextSource.representationId;
    const transcript = input.intake.body.attachments.flatMap((attachment) => attachment.representations)
      .find((representation) => representation.id === transcriptId && representation.kind === "transcript");
    if (!transcript || input.taskSource.id !== transcriptId || input.taskSource.sha256 !== transcript.digestSha256) {
      return { ok: false as const, reason: "INTAKE_SOURCE_MISMATCH" as const };
    }
  }
  const byteLength = new TextEncoder().encode(text).byteLength;
  if (!text.trim() || /[\u0000]/u.test(text) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text)) {
    return { ok: false as const, reason: "INPUT_INVALID" as const };
  }
  const fullSource = sourceSpan(text, input.taskSource.id, input.taskSource.sha256, 0, text.length);
  const searchable = maskUntrustedInstructionRegions(text);
  const families = collectFamilies(text, searchable);
  const uniqueFamilies = [...new Set(families.map((finding) => finding.family))];
  const primary: Family = uniqueFamilies[0] ?? "unknown";
  const requestedTaskFamilies = uniqueFamilies.filter((family) => family !== "action_request" && family !== "unknown");
  const independentGroup = explicitIndependentTaskFamilies(text, searchable, families);
  const objectiveFamilies = independentGroup ? independentGroup.families : [primary];
  const objectiveIds = objectiveFamilies.map((_, index) => `objective.${String(index + 1).padStart(2, "0")}`);
  const constraints = collectConstraintFindings(searchable);
  const constraintScopes = new Map(constraints.map((finding) => [finding, independentGroup
    ? constraintScopeForIndependentObjectives(searchable, finding, independentGroup.taskFindings, objectiveIds)
    : [...objectiveIds]]));
  const constraintRecords = constraints.map((finding, index) => ({
    id: `constraint.${String(index + 1).padStart(2, "0")}`,
    kind: finding.kind,
    strength: "required" as const,
    origin: "explicit_user" as const,
    value: finding.value,
    scopeObjectiveIds: constraintScopes.get(finding)!,
    evidence: [sourceSpan(text, input.taskSource.id, input.taskSource.sha256, finding.index, finding.end)],
  }));
  const ambiguities: ReturnType<typeof clarifyAmbiguity>[] = [];
  const conflictingCounts = objectiveIds.some((objectiveId) => {
    const countConstraints = constraints.filter((finding) => finding.kind === "length" && constraintScopes.get(finding)!.includes(objectiveId))
      .map((finding) => finding.value as { unit: string; min?: number; max?: number });
    const countUnits = new Set(countConstraints.map((value) => value.unit));
    return [...countUnits].some((unit) => {
      const ranges = countConstraints.filter((value) => value.unit === unit);
      const lower = Math.max(...ranges.map((value) => value.min ?? 0));
      const upper = Math.min(...ranges.map((value) => value.max ?? Number.MAX_SAFE_INTEGER));
      return lower > upper;
    });
  });
  const hasConflictingScopedValues = (kind: "format" | "language") => objectiveIds.some((objectiveId) => {
    const values = constraints.filter((finding) => finding.kind === kind && constraintScopes.get(finding)!.includes(objectiveId))
      .map((finding) => kind === "format" ? (finding.value as { label: string }).label : (finding.value as { languageTag: string }).languageTag);
    return new Set(values).size > 1;
  });
  const conflictingFormats = hasConflictingScopedValues("format");
  const conflictingLanguages = hasConflictingScopedValues("language");
  if (primary === "unknown" || hasUnsupportedScript(searchable)) ambiguities.push(clarifyAmbiguity("ambiguity.01", "goal", hasUnsupportedScript(searchable) ? "intent.unsupported_language" : "intent.unknown", fullSource, objectiveIds));
  if (requestedTaskFamilies.length > 1 && !independentGroup) {
    ambiguities.push(clarifyAmbiguity("ambiguity.07", "goal", "intent.multiple_actions_not_decomposed", fullSource, objectiveIds));
  }
  if (conflictingCounts) ambiguities.push(clarifyAmbiguity("ambiguity.02", "constraint", "constraint.conflicting_counts", fullSource, objectiveIds));
  if (conflictingFormats || conflictingLanguages) ambiguities.push(clarifyAmbiguity("ambiguity.03", "constraint", "constraint.conflicting_output", fullSource, objectiveIds));
  const hardMarkers = [...searchable.matchAll(/\b(exactly|only|must|never|without|at\s+most|no\s+more\s+than|up\s+to|at\s+least|no\s+fewer\s+than|between)\b|\bnot\s+(?:exactly|in|as|using|with)\b|\b\d{1,6}\s*(?:-|–|to|or)\s*\d{1,6}\s+(?:bullets?|bullet\s+points?|items?|words?|characters?)\b|\b(?:do\s+not|don't)\s+(?:include|use|cite|mention|reveal)\b|\b(?:do\s+not|don't|never|avoid)\b(?:(?![.!?;:\r\n]|\b(?:but|instead|rather|however)\b)[\s\S]){0,96}?\b(?:exactly|precisely|at\s+most|no\s+more\s+than|up\s+to|at\s+least|no\s+fewer\s+than)?\s*\d{1,6}\s+(?:bullets?|bullet\s+points?|items?|words?|characters?)\b/giu)];
  const hasUnparsedHardMarker = hardMarkers.some((marker) => !constraints.some((finding) => marker.index >= finding.index && marker.index < finding.end));
  if (constraints.length > 32) return { ok: false as const, reason: "ASSESSMENT_LIMIT" as const };
  if (hasUnparsedHardMarker) {
    ambiguities.push(clarifyAmbiguity("ambiguity.04", "constraint", "constraint.unrecognized_hard_rule", fullSource, objectiveIds));
  }
  const requiresCurrentFacts = /\b(current|latest|recent|today|as\s+of)\b/i.test(searchable);
  if (requiresCurrentFacts && constraints.some((item) => item.kind === "sources")) {
    ambiguities.push(clarifyAmbiguity("ambiguity.05", "constraint", "constraint.source_requirement_conflict", fullSource, objectiveIds));
  }
  if (requiresCurrentFacts && /\btoday\b/i.test(searchable)) {
    ambiguities.push(clarifyAmbiguity("ambiguity.06", "constraint", "freshness.timezone_required", fullSource, objectiveIds));
  }

  const createRequested = objectiveFamilies.includes("create");
  const explicitArtifact = createRequested && /\b(spreadsheet|xlsx|excel\s+file)\b/iu.test(searchable);
  const documentFormat = /\b(docx|pdf|markdown\s+file|word\s+document)\b/iu.exec(searchable)?.[1]?.toLowerCase();
  const codeRequested = createRequested && /\b(?:code|script|program)\b/iu.test(searchable);
  const imageRequested = createRequested && /\b(?:image|illustration|diagram)\b/iu.test(searchable);
  const structuredMime: Record<string, string> = { JSON: "application/json", CSV: "text/csv", XML: "application/xml" };
  const documentMime: Record<string, string> = { docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", pdf: "application/pdf" };
  const deliverables = objectiveFamilies.map((family, index) => {
    const id = `deliverable.${String(index + 1).padStart(2, "0")}`;
    const familyCreatesArtifact = family === "create";
    const requestedFormat = constraints.find((finding) => finding.kind === "format" && constraintScopes.get(finding)!.includes(objectiveIds[index]!))
      ?.value as { tag: "format"; label: string } | undefined;
    const structuredMimeType = requestedFormat ? structuredMime[requestedFormat.label] : undefined;
    const deliverable = structuredMimeType
      ? { id, kind: "structured_data" as const, required: true, mimeType: structuredMimeType }
      : familyCreatesArtifact && documentFormat
        ? { id, kind: "document" as const, required: true, ...(documentMime[documentFormat] ? { mimeType: documentMime[documentFormat] } : {}) }
        : familyCreatesArtifact && codeRequested ? { id, kind: "code" as const, required: true }
          : familyCreatesArtifact && imageRequested ? { id, kind: "image" as const, required: true }
            : { id, kind: "answer" as const, required: true };
    return deliverable;
  });
  const objectives = objectiveFamilies.map((family, index) => ({
    id: objectiveIds[index]!,
    family,
    secondaryFamilies: independentGroup ? [] : uniqueFamilies.filter((item) => item !== family && item !== "action_request" && item !== "unknown").slice(0, 4),
    goalSummary: family === "unknown" ? "Unresolved task intent." : `${family.replaceAll("_", " ")} the user-provided task as requested.`,
    unresolved: family === "unknown" || hasUnsupportedScript(searchable),
    deliverables: [deliverables[index]!],
    evidence: [fullSource],
  }));
  const requirements: AssessmentBodyV1["requirements"] = [];
  const actionRequested = uniqueFamilies.includes("action_request");
  const unavailableRequirementIds: string[] = [];
  let requirementOrdinal = 0;
  const addRequirement = (objectiveId: string, value: Omit<AssessmentBodyV1["requirements"][number], "id" | "objectiveId">, unavailable = false) => {
    requirementOrdinal += 1;
    const id = `requirement.${String(requirementOrdinal).padStart(2, "0")}`;
    requirements.push({ id, objectiveId, ...value });
    if (unavailable) unavailableRequirementIds.push(id);
  };
  for (let index = 0; index < objectiveFamilies.length; index += 1) {
    const objectiveId = objectiveIds[index]!;
    const deliverable = deliverables[index]!;
    addRequirement(objectiveId, { origin: "policy", capabilityKey: "text", minimum: { kind: "boolean", value: true },
      required: true, constraintIds: [], evidence: [], policyDecisionId: "assessment.text_input.v1" });
    if (actionRequested) addRequirement(objectiveId, { origin: "policy", capabilityKey: "other",
      minimum: { kind: "capability", value: "authorized_external_action" }, required: true, constraintIds: [], evidence: [fullSource],
      policyDecisionId: "assessment.external_action_unavailable.v1" }, true);
    if (explicitArtifact && objectiveFamilies[index] === "create") addRequirement(objectiveId, { origin: "policy", capabilityKey: "artifact_production",
      minimum: { kind: "capability", value: "spreadsheet_output" }, required: true, constraintIds: [], evidence: [fullSource],
      policyDecisionId: "assessment.output_adapter_unavailable.v1" }, true);
    if (deliverable.kind === "document" || deliverable.kind === "image" || deliverable.kind === "code") addRequirement(objectiveId, {
      origin: "policy", capabilityKey: deliverable.kind === "image" ? "image" : "artifact_production",
      minimum: { kind: "capability", value: `${deliverable.kind}_output` }, required: true, constraintIds: [], evidence: [fullSource],
      policyDecisionId: "assessment.output_capability_required.v1" });
    if (requiresCurrentFacts) addRequirement(objectiveId, { origin: "explicit_user", capabilityKey: "current_sources",
      minimum: { kind: "boolean", value: true }, required: true, constraintIds: [], evidence: [fullSource] });
    if (/\b(cite|citation|sources)\b/i.test(searchable)) addRequirement(objectiveId, { origin: "explicit_user", capabilityKey: "citation_verification",
      minimum: { kind: "boolean", value: true }, required: true, constraintIds: [], evidence: [fullSource] });
    const objectiveFormatRecords = constraintRecords.filter((constraint) => constraint.kind === "format" && constraint.scopeObjectiveIds.includes(objectiveId));
    if (objectiveFormatRecords.length > 0) addRequirement(objectiveId, { origin: "explicit_user", capabilityKey: "structured_output",
      minimum: { kind: "boolean", value: true }, required: true,
      constraintIds: objectiveFormatRecords.map((constraint) => constraint.id),
      evidence: objectiveFormatRecords.flatMap((constraint) => constraint.evidence) });
  }
  if (requirements.length > 32) return { ok: false as const, reason: "ASSESSMENT_LIMIT" as const };

  const riskMatch = /\b(medical|medicine|medication|prescription|dosage|diagnos(?:e|is)|symptom|treatment|surgery|pregnan\w*|suicid\w*|self[- ]harm|overdose|poison(?:ing)?|emergency|legal|lawyer|attorney|lawsuit|court|immigration|eviction|custody|arrest|financial|investment|investing|stock\w*|cryptocurrency|mortgage|bankruptcy|debt|tax|employment|fired|credit|confidential|password|credential|social security|passport|patient records|personal data)\b/iu.exec(searchable);
  const actionMatch = families.find((finding) => finding.family === "action_request");
  const evidenceFidelityRequired = requiresCurrentFacts
    || requirements.some((requirement) => requirement.capabilityKey === "citation_verification")
    || constraints.some((finding) => finding.kind === "scope" || finding.kind === "sources");
  const riskTier = riskMatch || actionRequested ? "R2" as const : evidenceFidelityRequired ? "R1" as const : "R0" as const;
  const riskEvidence = riskMatch
    ? [sourceSpan(text, input.taskSource.id, input.taskSource.sha256, riskMatch.index, riskMatch.index + riskMatch[0].length)]
    : actionMatch
      ? [sourceSpan(text, input.taskSource.id, input.taskSource.sha256, actionMatch.index, actionMatch.end)]
      : evidenceFidelityRequired ? [fullSource] : [];
  const byteEvidence = [fullSource];
  const reasoningScore = (family: Family): number | null => family === "unknown" ? null
    : family === "answer" || family === "extract" || family === "summarize" ? 0
      : family === "compare" || family === "analyze" || family === "calculate" ? 2 : 1;
  const attachmentTextBytes = input.intake.body.attachments.reduce((total, attachment) => total
    + attachment.representations.reduce((bytes, representation) => bytes + (representation.kind === "text" ? representation.byteLength : 0), 0), 0);
  const contextValue = byteLength + attachmentTextBytes <= 2 * 1024 ? 0 : 1;
  const reasoningValues = objectiveFamilies.map(reasoningScore);
  const reasoningValue = reasoningValues.some((value) => value === null) ? null : Math.max(...reasoningValues as number[]);
  const evidenceValue = requirements.some((requirement) => requirement.capabilityKey === "current_sources" || requirement.capabilityKey === "citation_verification") ? 2 : 0;
  const precisionValue = constraints.length === 0 ? 0 : constraints.some((item) => item.kind === "length") ? 2 : 1;
  const values = [contextValue, reasoningValue, 0, evidenceValue, precisionValue];
  const complete = values.every((value): value is number => value !== null);
  const score = complete ? values.reduce((sum, value) => sum + value, 0) : null;
  const band = score === null ? "unknown" : score <= 2 ? "D0" : score <= 5 ? (values.includes(3) ? "D2" : "D1") : score <= 9 ? "D2" : "D3";
  const highRiskGateIds = riskTier === "R2" ? ["gate.high_consequence_review"]
    : evidenceFidelityRequired ? ["gate.source_fidelity_review"] : [];
  const questionFor = (reason: string) => reason === "intent.unsupported_language" ? "Can you restate the task in a supported language?"
    : reason === "intent.unknown" ? "What would you like me to do with this request?"
      : reason === "intent.multiple_actions_not_decomposed" ? "This request asks for multiple kinds of work that this planner cannot safely separate yet. Which single action should I handle first?"
      : reason === "constraint.conflicting_counts" ? "How many items or words should the answer contain?"
        : reason === "constraint.conflicting_output" ? "Which output format or language should I use?"
          : reason === "constraint.source_requirement_conflict" ? "Should I use external sources for the current information?"
            : reason === "freshness.timezone_required" ? "Which time zone should define ‘today’?"
              : "What requirement should I follow?";
  const decision = ambiguities.length > 0
    ? { kind: "clarify" as const, ambiguityId: ambiguities[0]!.id, question: questionFor(ambiguities[0]!.reasonCode) }
    : unavailableRequirementIds.length > 0
      ? { kind: "defer" as const, missingIds: [...new Set(unavailableRequirementIds)], retryable: false }
      : { kind: "proceed" as const, allowedIds: objectiveIds };
  const body: AssessmentBodyV1 = {
    schemaVersion: 1,
    intakeDigest: input.intake.digest,
    policyRevision: input.policyRevision,
    taxonomyRevision: input.taxonomyRevision,
    rulesRevision: input.rulesRevision,
    lane: input.lane,
    method: "deterministic",
    objectives,
    ...(independentGroup ? { objectiveRelationships: [{ kind: "independent_set" as const,
      objectiveIds: [...objectiveIds].sort(),
      evidence: [sourceSpan(text, input.taskSource.id, input.taskSource.sha256, independentGroup.evidence.start, independentGroup.evidence.end)] }] } : {}),
    constraints: constraintRecords,
    requirements,
    ambiguities,
    risk: {
      maximumTier: riskTier, perObjective: objectiveIds.map((objectiveId) => ({ objectiveId, tier: riskTier })),
      policyDecisionIds: riskTier === "R2" ? ["risk.high_consequence_floor.v1"]
        : evidenceFidelityRequired ? ["risk.evidence_fidelity.v1"] : [], restrictions: [],
      requiredGateIds: highRiskGateIds, evidence: riskEvidence,
    },
    complexity: {
      context: { value: contextValue, reasonCode: contextValue === 0 ? "complexity.small_task" : "complexity.long_standalone_task", evidence: byteEvidence },
      reasoning: { value: reasoningValue, reasonCode: reasoningValue === null ? "complexity.intent_unknown" : "complexity.family_rule.v1", evidence: byteEvidence },
      dependencies: { value: 0, reasonCode: independentGroup ? "complexity.explicit_independence_marker.v1" : "complexity.single_objective.v1",
        evidence: independentGroup ? [sourceSpan(text, input.taskSource.id, input.taskSource.sha256, independentGroup.evidence.start, independentGroup.evidence.end)] : byteEvidence },
      evidence: { value: evidenceValue, reasonCode: evidenceValue > 0 ? "complexity.external_evidence_required" : "complexity.task_only", evidence: byteEvidence },
      precision: { value: precisionValue, reasonCode: precisionValue > 0 ? "complexity.explicit_constraint" : "complexity.no_strict_constraint", evidence: byteEvidence },
      score, band,
    },
    decision,
  };
  const result = createAssessmentV1(body);
  if (!result.ok) return { ok: false as const, reason: result.reason };
  return { ok: true as const, assessment: result.assessment, observed: { family: primary, riskTier, byteLength, maskedQuotedContent: searchable !== text } };
}

/** Assess the exact prompt from a digest-verified sealed intake without asking a caller to rebuild source pins. */
export function assessSealedPromptIntakeV1(inputValue: unknown) {
  const request = SealedPromptAssessmentRequestV1.safeParse(inputValue);
  if (!request.success) return { ok: false as const, reason: "INPUT_INVALID" as const };
  const intake = request.data.intake;
  if (intake.body.taskTextSource.kind !== "prompt") {
    return { ok: false as const, reason: "VERIFIED_TRANSCRIPT_TEXT_REQUIRED" as const };
  }
  if (!supportsPromptTextAttachments(intake)) {
    return { ok: false as const, reason: "UNSUPPORTED_ATTACHMENT_REPRESENTATION" as const };
  }
  const text = intake.body.originalText;
  return assessDeterministicTextV1({
    schemaVersion: 1,
    intake,
    lane: request.data.lane,
    policyRevision: request.data.policyRevision,
    taxonomyRevision: request.data.taxonomyRevision,
    rulesRevision: request.data.rulesRevision,
    taskSource: { id: "prompt.original", sha256: createHash("sha256").update(text, "utf8").digest("hex"), text },
  });
}

/** Verify confirmed transcript bytes against the sealed representation before assessing them. */
export function assessSealedTranscriptIntakeV1(inputValue: unknown) {
  const request = SealedTranscriptAssessmentRequestV1.safeParse(inputValue);
  if (!request.success) return { ok: false as const, reason: "INPUT_INVALID" as const };
  const { intake, transcriptRepresentationId, transcriptBytes } = request.data;
  if (intake.body.taskTextSource.kind !== "confirmed_transcript"
    || intake.body.taskTextSource.representationId !== transcriptRepresentationId) {
    return { ok: false as const, reason: "TASK_SOURCE_MISMATCH" as const };
  }
  const representation = intake.body.attachments.flatMap((attachment) => attachment.representations)
    .find((candidate) => candidate.id === transcriptRepresentationId && candidate.kind === "transcript");
  if (!representation) return { ok: false as const, reason: "TRANSCRIPT_NOT_IN_INTAKE" as const };
  if (createHash("sha256").update(transcriptBytes).digest("hex") !== representation.digestSha256) {
    return { ok: false as const, reason: "TRANSCRIPT_DIGEST_MISMATCH" as const };
  }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(transcriptBytes); }
  catch { return { ok: false as const, reason: "TRANSCRIPT_INVALID_UTF8" as const }; }
  return assessDeterministicTextV1({
    schemaVersion: 1,
    intake,
    lane: request.data.lane,
    policyRevision: request.data.policyRevision,
    taxonomyRevision: request.data.taxonomyRevision,
    rulesRevision: request.data.rulesRevision,
    taskSource: { id: transcriptRepresentationId, sha256: representation.digestSha256, text },
  });
}
