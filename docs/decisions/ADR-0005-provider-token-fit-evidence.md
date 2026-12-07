# ADR-0005: Provider token-fit evidence before route selection

**Status:** Owner-approved local-only policy. Text estimator, empirical calibration path, and uncertainty-aware route/dispatch evidence are implemented in source; real-provider calibration coverage, held-out qualification, multimodal counters, and production approval remain open.  
**Date:** 22 November 2026

## Context

Route search and cost derivation need an input-token estimate to compare exact selected model context and calculate cost. The route source must not invent limits, use prompt byte length as a token estimate, or treat a route-option digest as evidence. Local token counts can differ from provider-reported input usage, especially across model generations, tools, structured messages, code, languages, and multimodal payloads. The estimate must therefore include a calibrated uncertainty envelope and remain pinned to the plan candidate, node, provider/model, route revision, adapter/serializer/tokenizer revisions, modality profile, and validity interval.

The router must evaluate candidate routes before it has selected one. Calling provider token-count endpoints at that point would send task content to multiple providers before route authorization. The owner explicitly rejected pre-route count egress and asked for local estimates calibrated against actual provider usage, conservative context margins, and explicit multimodal uncertainty handling. Remote count endpoints may remain an optional future capability, but are not required for routing.

## Decision

1. Route planning uses a local, versioned, provider/model/API-surface-aware estimator over the exact canonical request body emitted by the same serializer used for dispatch. It returns an estimate, not a guaranteed provider count; counting UTF-8 bytes as tokens is prohibited.
2. Each counter revision declares its supported provider, API surface, model identity/version range, serializer revision, fields, and modalities. Calibration is isolated by that exact profile. A provider/model generation change, serializer change, new tool/schema shape, or new modality cannot silently reuse an unrelated calibration.
3. Persisted provider usage from completed requests calibrates local estimates. A versioned calibration policy derives an empirical positive-error envelope from a minimum, recent, profile-matched sample set and adds a configured conservative safety margin. Evidence records the estimate, resulting upper planning bound, observed error envelope, margin, sample count, calibration digest, and validity. The envelope is an operational safety control, not a mathematical guarantee about future provider behavior.
4. Route fit uses the conservative planning bound plus the reserved output ceiling against the source-backed model context limit. Dispatch recomputes the local estimate on the final serialized request and requires it to match the prepared proof; it re-applies the current conservative margin before requesting a send permit.
5. Each supported modality and structured field requires a model-aware estimator and its own sufficient calibration coverage. Missing support, stale/small samples, a calibration drift breach, or an upper bound that does not fit causes the route to be excluded or the request to be segmented/reduced/rejected before send. The user-facing status must expose uncertainty or a context-fit failure without showing private tokenization internals.
6. Route search never calls provider count endpoints, acquires credentials, or sends prompt content for counting. Optional remote count providers require a separate explicit product/privacy/authorization decision and are not a launch dependency.

## Provider evidence reviewed

- OpenAI's [`tiktoken` project](https://github.com/openai/tiktoken) documents model-associated BPE encodings; OpenAI's own [advanced-usage guide](https://developers.openai.com/api/docs/guides/advanced-usage) cautions that Chat Completions include message-format tokens and that text-only local counts omit some request structure. The local adapter must model the exact supported Chat Completions body and calibrate against `usage.prompt_tokens`.
- Anthropic's [token-counting guide](https://platform.claude.com/docs/en/build-with-claude/token-counting) describes a remote structured-input counter but the owner rejected using it as a required pre-route call. Anthropic's archived [`@anthropic-ai/tokenizer`](https://github.com/anthropics/anthropic-tokenizer-typescript) explicitly says its algorithm is inaccurate for Claude 3 and only a rough approximation for newer models. It may be evaluated as a seed estimator only if model-aware calibration and safety margins make it useful; it cannot authorize itself or be called exact.
- The owner explicitly chose local estimates calibrated against actual provider usage, conservative margins for context enforcement, explicit multimodal uncertainty handling, and no required pre-route egress. Optional external count APIs may be added only as a separate future capability.

## Required implementation sequence

- [x] Inventory and serialize the supported text-only OpenAI Chat Completions and Anthropic Messages request bodies through a shared canonical serializer. Tool calls, structured output, and multimodal bodies are explicitly unsupported and fail closed; support for their request fields remains open.
- [ ] Complete the pinned-counter review, including license and integrity records, model-to-encoding coverage, and upgrade policy. Current code pins `tiktoken` 1.0.22, uses its exact model map for recognized OpenAI text models, and uses a named cross-provider proxy tokenizer for Anthropic that cannot authorize routing without separate empirical calibration.
- [x] Implement local text-only estimators for the supported API surfaces over the exact canonical request bytes. The estimate declares non-exact assurance and its tokenizer mode/revision; unsupported payload shapes, unknown OpenAI model mappings, and tokenization errors stop route eligibility. This does not support images, audio, video, tools, or structured-output costs.
- [x] Persist and read profile-matched calibration evidence from actual provider usage. The path pins provider/model/API/route/adapter/serializer/tokenizer and text modality, enforces recent sample and policy bounds, derives a positive-error envelope with a configurable conservative margin, and carries its digest/expiry into route and execution fit evidence. No production provider has supplied sufficient accepted samples yet.
- [x] Add uncertainty-aware route and dispatch evidence for the text-only scope. The conservative input upper bound plus reserved output is compared with a source-backed context limit; dispatch recomputes exact request parity and current calibration. Unsupported modalities and insufficient, stale, or drifting calibration fail closed; route reduction/segmentation and additional modality support remain open.
- [ ] Qualify calibration behavior against held-out provider usage, including tools, schemas, non-English/code text, images, PDFs, and unsupported modalities. Report error rates and worst observed undercount by profile, not just average accuracy.
- [x] Resolve pre-route token-count egress: the owner chose local calibrated estimates; provider count endpoints remain optional and are not required for routing.
- [x] Add strict versioned counter, calibration-source, execution-fit, and route-fit contracts. Bind evidence to request bytes, route, deployment, serializer, tokenizer, model, modality profile, calibration, and validity pins.
- [x] Add persisted route/execution calibration readers and source-backed model context/output limit checks. Route-time and dispatch-time SQL source behavior still lacks qualification, and conflicting live provider/catalog rows have not been exercised.
- [ ] Build provider-specific conformance corpora for supported models and payload shapes. Compare against provider-authoritative counts where available without moving user task content outside the approved test dataset.
- [ ] Qualify both the route-time counter and dispatch-time exact-body parity, including boundary-fit, one-token-over, unsupported-field, unicode, escaping, tools, structured-output, and revision-change cases.
- [ ] Account for counter compute and all provider usage classes in the full-cost ledger; do not infer savings from token counts alone.

## Consequences

This decision prevents route selection from causing hidden provider egress and makes uncertainty visible to planning. The local estimator, calibration store, source-backed model limits, and fit gates now exist in code, but source presence is not operational evidence. No exact provider counts are guaranteed, no multimodal route is eligible, and no cost-reduction or context-safety claim is justified before live calibration and held-out qualification.

## Acceptance evidence

Before any route worker or live provider path is enabled, each supported profile must have a pinned local estimator, sufficient recent calibration from actual provider usage, and a versioned margin policy. Held-out qualification must report undercount/error rates and show that estimate-plus-margin rejects or reduces requests that do not fit the source-backed model limit. The selected route must retain estimator/calibration/model-limit provenance; dispatch must recompute on the exact payload and recheck current calibration; unsupported or drifting profiles must stop before provider egress. No guarantee of exact provider counts or zero context failures may be claimed.
