import type { ApiFormat } from '@omnicross/contracts/llm-config';

import { OpenAIOperationError } from '../../openai-operation';
import { isCodexThreadDeliveryReceipt } from '../../transformer/transformers/utils/responsesBookkeeping';

export type ResponsesProfile = 'native' | 'reduced';

export interface ResponsesProfileDeclaration {
  readonly authMode: 'byo' | 'subscription';
  readonly providerApiFormat?: ApiFormat;
  readonly subscriptionProviderId?: string;
  readonly subscriptionTransformerNames?: readonly string[];
  readonly upstreamUrl?: string;
}

export interface ReducedResponsesCapabilities {
  /** Whether the target wire can preserve `reasoning.summary`. */
  readonly reasoningSummary: boolean;
  /**
   * Whether the target wire has a structured-output counterpart for the
   * Responses `text.format` (chat `response_format`, Gemini
   * `responseMimeType`/`responseSchema`). Anthropic-shaped wires have none —
   * a structured-output contract there must fail loudly, not answer free text.
   */
  readonly textFormat: boolean;
}

/**
 * Resolve the protocol contract from explicit provider metadata. Transformer
 * instance identity and transformer-array equality are deliberately irrelevant.
 */
export function classifyResponsesProfile(
  declaration: ResponsesProfileDeclaration,
): ResponsesProfile {
  if (declaration.authMode === 'byo') {
    return declaration.providerApiFormat === 'openai-response' ? 'native' : 'reduced';
  }

  if (
    declaration.subscriptionProviderId === 'codex' &&
    declaration.subscriptionTransformerNames?.includes('openai-response') &&
    isResponsesCreateUrl(declaration.upstreamUrl)
  ) {
    return 'native';
  }
  return 'reduced';
}

/**
 * Resolve reduced-profile fidelity from the same declarative route metadata
 * used for classification. This must stay independent of transformer-service
 * resolution so unsupported requests fail before auth or transformer lookup.
 */
export function resolveReducedResponsesCapabilities(
  declaration: ResponsesProfileDeclaration,
): ReducedResponsesCapabilities {
  if (declaration.authMode === 'byo') {
    return {
      reasoningSummary: declaration.providerApiFormat === 'openai-response',
      textFormat: declaration.providerApiFormat !== 'anthropic',
    };
  }

  const transformerNames = declaration.subscriptionTransformerNames ?? [];
  return {
    // An empty subscription chain falls back to OpenAIResponseTransformer in
    // resolveSubscriptionChain, so it has the same summary fidelity.
    reasoningSummary:
      transformerNames.length === 0 || transformerNames.includes('openai-response'),
    textFormat: !transformerNames.includes('anthropic'),
  };
}

function isResponsesCreateUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return new URL(value).pathname.replace(/\/+$/, '').endsWith('/responses');
  } catch {
    return false;
  }
}

// ── Reduced-profile admission policy (three tiers) ─────────────────────────
//
// The codex CLI (and any Responses-native client) evolves its request surface
// every few months. A strict unknown-field 400 turns each such update into
// client downtime, so top-level fields are tiered instead:
//
//   1. KNOWN (TOP_LEVEL_FIELDS) — validated, then mapped where representable
//      or audited-dropped where they are session hints. `tool_choice` /
//      `parallel_tool_calls` / `top_p` are representable on every reduced
//      target (chat native; Anthropic maps them; Gemini maps tool_choice+top_p
//      and drops parallel_tool_calls). `store:false`, `include`,
//      `truncation`, `prompt_cache_key`, `text.verbosity` are codex's
//      stateless-session contract — no reduced-wire meaning, and none is a
//      server-state REFERENCE, so they are dropped at the transform boundary
//      with a dropped_field audit (field NAMES only). `text.format` splits
//      from its sibling: it is the structured-output CONTRACT — mapped onto
//      wires with a counterpart (chat `response_format`, Gemini
//      `responseSchema`) and REFUSED on wires without one (Anthropic-shaped),
//      because silently answering free text where the caller parses JSON
//      corrupts the caller.
//   2. DENIED (DENIED_TOP_LEVEL_FIELDS) — serving these SILENTLY WRONG is the
//      risk, not lost fidelity: `previous_response_id` references server-side
//      state on the ORIGINAL provider; `background:true` switches the
//      response protocol to async job semantics. These fail loudly.
//   3. UNKNOWN — admitted and audit-dropped. The transform layers below are
//      field-by-field builders, so an unknown field physically cannot reach
//      the upstream; the gate's job is to report it (the returned names feed
//      the dropped_field counter), not to break the client over a knob it
//      will never see honored.
//
// Nested CARRIERS stay strict at the TYPE level: an unknown input-item /
// content-part / tool_choice type can carry conversation content, and
// dropping one silently corrupts the history — that stays a loud, structured
// 400. Grammar-constrained custom tools preserve their declaration and enforce
// the complete generated input locally; genuinely hosted tools stay native-only.
// Nested FIELDS are metadata-tier: every codex ResponseItem variant
// carries optional bookkeeping (`id`, `status`, `phase`, passthrough blocks,
// encrypted duplicates) for the ORIGINAL provider's dedup/state — the stateless
// relay reads only each type's content fields, so extra fields are admitted
// and audit-dropped by name (collectDroppableExtras). `reasoning` sub-fields
// get the same treatment (knob container).
type StringLookup = Readonly<Record<string, true>>;
const TOP_LEVEL_FIELDS: StringLookup = {
  model: true, input: true, instructions: true, prompt: true, stream: true,
  max_output_tokens: true, temperature: true, top_p: true, reasoning: true,
  tools: true, tool_choice: true, parallel_tool_calls: true, store: true,
  include: true, prompt_cache_key: true, truncation: true, text: true,
};
const DENIED_TOP_LEVEL_FIELDS: StringLookup = { previous_response_id: true, background: true };
const REASONING_EFFORTS: StringLookup = { none: true, minimal: true, low: true, medium: true, high: true, xhigh: true };
const REASONING_SUMMARIES: StringLookup = { auto: true, concise: true, detailed: true };
const TOOL_CHOICE_MODES: StringLookup = { auto: true, none: true, required: true };
const TOOL_CHOICE_ALLOWED_MODES: StringLookup = { auto: true, required: true };
const TRUNCATION_VALUES: StringLookup = { auto: true, none: true };
const TEXT_FORMAT_TYPES: StringLookup = { text: true, json_object: true, json_schema: true };
const MESSAGE_ROLES: StringLookup = { developer: true, system: true, user: true, assistant: true };
const TEXT_PART_TYPES: StringLookup = { text: true, input_text: true, output_text: true, summary_text: true };

export function unsupportedResponsesCapability(
  path: string,
  detail = 'cannot be represented by the reduced Responses profile',
): OpenAIOperationError {
  return new OpenAIOperationError({
    status: 400,
    code: 'unsupported_capability',
    message: `${path} ${detail}`,
  });
}

function fail(path: string, detail?: string): never {
  throw unsupportedResponsesCapability(path, detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertOnlyFields(
  value: Record<string, unknown>,
  allowed: StringLookup,
  path: string,
): void {
  for (const field of Object.keys(value)) {
    if (!Object.hasOwn(allowed, field)) fail(`${path}.${field}`);
  }
}

function assertString(value: unknown, path: string): asserts value is string {
  if (typeof value !== 'string') fail(path, 'must be a string');
}

function validateTextPart(value: unknown, path: string, dropped: string[]): void {
  if (!isRecord(value)) fail(path, 'must be a text content part');
  const type = value.type;
  // Inline images (codex's view_image results / pasted screenshots) ARE
  // relayable: every reduced target has a vision shape (Anthropic image
  // blocks incl. tool_result, chat image_url parts, Gemini inlineData). Only
  // the INLINE form is admitted — a `file_id` references the ORIGINAL
  // provider's file store and cannot be served here.
  if (type === 'input_image') {
    assertOnlyFields(value, IMAGE_PART_FIELDS, path);
    if (typeof value.image_url !== 'string' || !value.image_url) {
      fail(`${path}.image_url`, 'must be an inline image URL (file_id references cannot be relayed)');
    }
    if (value.detail !== undefined) assertString(value.detail, `${path}.detail`);
    return;
  }
  // Inline audio clips (codex's script-runner turns a printed audio data URL
  // into an `input_audio` output part). No reduced target can carry audio in
  // a tool result, so the decode replaces it with an explicit text
  // placeholder + drop audit (same degrade as `image omitted` on a
  // non-vision model) instead of 400-ing the whole resumed session. Only the
  // INLINE form is admitted; a file reference cannot be served here.
  if (type === 'input_audio') {
    assertOnlyFields(value, AUDIO_PART_FIELDS, path);
    if (typeof value.audio_url !== 'string' || !value.audio_url) {
      fail(`${path}.audio_url`, 'must be an inline audio URL (file references cannot be relayed)');
    }
    return;
  }
  if (typeof type !== 'string' || !Object.hasOwn(TEXT_PART_TYPES, type)) {
    fail(`${path}.type`, 'is not a supported text content part');
  }
  // Output-part bookkeeping (annotations, logprobs) is metadata-tier — the
  // ORIGINAL provider's citation/logprob record, meaningless on a reduced
  // target wire and dropped by the transformer's text-part reader (it reads
  // only .text). codex records them on every assistant message in a rollout,
  // so refusing them 400s a resumed session instead of dropping metadata.
  collectDroppableExtras(value, TEXT_PART_FIELDS, path, dropped);
  assertString(value.text, `${path}.text`);
}

function validateTextContent(value: unknown, path: string, dropped: string[]): void {
  if (typeof value === 'string') return;
  if (!Array.isArray(value) || value.length === 0) {
    fail(path, 'must be text or a non-empty array of text parts');
  }
  value.forEach((part, index) => validateTextPart(part, `${path}[${index}]`, dropped));
}

const MESSAGE_FIELDS: StringLookup = { type: true, role: true, content: true };
const CALL_FIELDS: StringLookup = { type: true, call_id: true, name: true, namespace: true, arguments: true };
const CUSTOM_CALL_FIELDS: StringLookup = { type: true, call_id: true, name: true, namespace: true, input: true };
const OUTPUT_FIELDS: StringLookup = { type: true, call_id: true, output: true };
/** A client-side result with no call to answer is addressed by name instead. */
const NAMED_OUTPUT_FIELDS: StringLookup = { type: true, name: true, namespace: true, output: true };
const ADDITIONAL_TOOLS_FIELDS: StringLookup = { type: true, role: true, tools: true };
const IMAGE_PART_FIELDS: StringLookup = { type: true, image_url: true, detail: true };
const AUDIO_PART_FIELDS: StringLookup = { type: true, audio_url: true };
const TEXT_PART_FIELDS: StringLookup = { type: true, text: true };
const FUNCTION_TOOL_FIELDS: StringLookup = { type: true, name: true, description: true, parameters: true };
const CUSTOM_TOOL_FIELDS: StringLookup = { type: true, name: true, description: true, format: true };
const NAMESPACE_TOOL_FIELDS: StringLookup = { type: true, name: true, description: true, tools: true };
const NAMED_TOOL_CHOICE_FIELDS: StringLookup = { type: true, name: true };
const ALLOWED_TOOLS_CHOICE_FIELDS: StringLookup = { type: true, mode: true, tools: true };
const TYPE_FIELD: StringLookup = { type: true };
const TEXT_FIELDS: StringLookup = { verbosity: true, format: true };
const TEXT_FORMAT_FIELDS: StringLookup = { type: true, name: true, strict: true, schema: true };

/**
 * Item/field-tier flip (the 2026-09-23 codex-Lite fallout): every ResponseItem
 * variant carries OPTIONAL BOOKKEEPING (`id`, `status`, `phase`,
 * `internal_chat_message_metadata_passthrough`, `encrypted_function_args`, …)
 * that exists for the ORIGINAL provider's dedup/state and is meaningless to a
 * stateless relay — the transformer drops them naturally (it reads only the
 * content fields). So: validate the CONTENT fields per type, and treat any
 * other field as droppable metadata (collected into the audit list). A future
 * codex adding another bookkeeping field can no longer 400 here. Only the
 * item TYPE stays gated — an unknown type may carry conversation content.
 */
function collectDroppableExtras(
  value: Record<string, unknown>,
  contentFields: StringLookup,
  path: string,
  dropped: string[],
): void {
  for (const field of Object.keys(value)) {
    if (!Object.hasOwn(contentFields, field)) dropped.push(`${path}.${field}`);
  }
}

function validateToolDeclaration(
  value: unknown,
  path: string,
  dropped: string[],
  allowNamespace = false,
): void {
  if (!isRecord(value)) fail(path, 'must be a tool declaration object');
  const type = value.type;
  if (type === 'function') {
    // `strict` and future declaration knobs ride along as droppable extras.
    collectDroppableExtras(value, FUNCTION_TOOL_FIELDS, path, dropped);
    assertString(value.name, `${path}.name`);
    if (value.description !== undefined) assertString(value.description, `${path}.description`);
    if (value.parameters !== undefined && !isRecord(value.parameters)) {
      fail(`${path}.parameters`, 'must be an object');
    }
    return;
  }
  if (type === 'custom') {
    if (value.format !== undefined) {
      if (!isRecord(value.format)) fail(`${path}.format`, 'must be a custom format object');
      if (value.format.type === 'grammar') {
        if (value.format.syntax !== 'lark' && value.format.syntax !== 'regex') {
          fail(`${path}.format.syntax`, 'must be "lark" or "regex"');
        }
        if (typeof value.format.definition !== 'string') {
          fail(`${path}.format.definition`, 'must be a grammar string');
        }
      } else if (value.format.type !== 'text') {
        fail(`${path}.format.type`, 'must be "text" or "grammar"');
      }
    }
    collectDroppableExtras(value, CUSTOM_TOOL_FIELDS, path, dropped);
    assertString(value.name, `${path}.name`);
    if (value.description !== undefined) assertString(value.description, `${path}.description`);
    return;
  }
  if (type === 'namespace' && allowNamespace) {
    collectDroppableExtras(value, NAMESPACE_TOOL_FIELDS, path, dropped);
    assertString(value.name, `${path}.name`);
    if (value.description !== undefined) assertString(value.description, `${path}.description`);
    if (!Array.isArray(value.tools)) fail(`${path}.tools`, 'must be an array');
    value.tools.forEach((tool, index) =>
      validateToolDeclaration(tool, `${path}.tools[${index}]`, dropped, true));
    return;
  }
  // A hosted tool is not a client function. Partial degradation also changes
  // the requested capability contract, even when other functions remain.
  if (typeof type === 'string' && type !== '') {
    fail(`${path}.type`, 'requires native Responses tool support');
  }
  fail(`${path}.type`, 'must be a tool type string');
}

function validateToolChoice(value: unknown, path: string): void {
  if (typeof value === 'string') {
    if (!Object.hasOwn(TOOL_CHOICE_MODES, value)) {
      fail(path, 'must be "auto", "none", "required", a named tool choice, or an allowed_tools choice');
    }
    return;
  }
  if (!isRecord(value)) fail(path, 'must be a tool choice');
  if (value.type === 'function' || value.type === 'custom') {
    assertOnlyFields(value, NAMED_TOOL_CHOICE_FIELDS, path);
    assertString(value.name, `${path}.name`);
    return;
  }
  if (value.type === 'allowed_tools') {
    assertOnlyFields(value, ALLOWED_TOOLS_CHOICE_FIELDS, path);
    if (typeof value.mode !== 'string' || !Object.hasOwn(TOOL_CHOICE_ALLOWED_MODES, value.mode)) {
      fail(`${path}.mode`, 'must be "auto" or "required"');
    }
    if (!Array.isArray(value.tools) || value.tools.length === 0) {
      fail(`${path}.tools`, 'must be a non-empty array');
    }
    value.tools.forEach((tool, index) => {
      const toolPath = `${path}.tools[${index}]`;
      if (!isRecord(tool) || (tool.type !== 'function' && tool.type !== 'custom')) {
        fail(`${toolPath}.type`, 'must be a function or custom tool choice');
      }
      assertOnlyFields(tool, NAMED_TOOL_CHOICE_FIELDS, toolPath);
      assertString(tool.name, `${toolPath}.name`);
    });
    return;
  }
  fail(`${path}.type`, 'is a hosted or unsupported tool choice');
}

function validateInputItem(value: unknown, path: string, dropped: string[]): void {
  if (!isRecord(value)) fail(path, 'must be a supported input item');
  const type = typeof value.type === 'string' ? value.type : undefined;

  if (type === undefined || type === 'message') {
    collectDroppableExtras(value, MESSAGE_FIELDS, path, dropped);
    if (typeof value.role !== 'string' || !Object.hasOwn(MESSAGE_ROLES, value.role)) {
      fail(`${path}.role`, 'is not a supported message role');
    }
    // An EMPTY content array is recorded by codex on a final_answer message
    // that streamed no text; it carries no conversation content, and the
    // transformer already drops a contentless message. Admit it (dropping a
    // named audit line) instead of 400-ing a resumed session.
    if (Array.isArray(value.content) && value.content.length === 0) {
      dropped.push(`${path}.content[]`);
      return;
    }
    validateTextContent(value.content, `${path}.content`, dropped);
    return;
  }
  // Admitted and then SKIPPED by the transformer (SKIPPED_INPUT_ITEM_TYPES):
  // `reasoning` is model-internal thinking (its summary/encrypted_content are
  // regenerated, never relayed); `agent_message` is agent-channel bookkeeping;
  // `configuration_update` is the harness's marker that the reasoning effort
  // changed mid-session — its effect is already baked into the history that
  // follows it. None carries conversation content the upstream needs.
  if (type === 'reasoning' || type === 'agent_message' || type === 'configuration_update') {
    collectDroppableExtras(value, TYPE_FIELD, path, dropped);
    return;
  }
  if (type === 'function_call') {
    collectDroppableExtras(value, CALL_FIELDS, path, dropped);
    assertString(value.call_id, `${path}.call_id`);
    assertString(value.name, `${path}.name`);
    if (value.namespace !== undefined) assertString(value.namespace, `${path}.namespace`);
    assertString(value.arguments, `${path}.arguments`);
    return;
  }
  if (type === 'custom_tool_call') {
    collectDroppableExtras(value, CUSTOM_CALL_FIELDS, path, dropped);
    assertString(value.call_id, `${path}.call_id`);
    assertString(value.name, `${path}.name`);
    if (value.namespace !== undefined) assertString(value.namespace, `${path}.namespace`);
    assertString(value.input, `${path}.input`);
    return;
  }
  if (type === 'function_call_output' || type === 'custom_tool_call_output') {
    if (isCodexThreadDeliveryReceipt(value)) {
      dropped.push(`${path}(codex_tui.send_message_to_thread)`);
      return;
    }
    if (value.call_id === undefined) {
      // A client-side result with NO call to answer: codex desktop injects
      // Companion Page snapshots (`codex_apps_*`, namespace `agent`) addressed
      // by `name`/`namespace` instead of `call_id`. The output is conversation
      // content — the transformer carries it as a user note.
      collectDroppableExtras(value, NAMED_OUTPUT_FIELDS, path, dropped);
      assertString(value.name, `${path}.name`);
      if (value.namespace !== undefined) assertString(value.namespace, `${path}.namespace`);
      validateTextContent(value.output, `${path}.output`, dropped);
      return;
    }
    collectDroppableExtras(value, OUTPUT_FIELDS, path, dropped);
    assertString(value.call_id, `${path}.call_id`);
    validateTextContent(value.output, `${path}.output`, dropped);
    return;
  }
  if (type === 'additional_tools') {
    collectDroppableExtras(value, ADDITIONAL_TOOLS_FIELDS, path, dropped);
    if (!Array.isArray(value.tools)) fail(`${path}.tools`, 'must be an array');
    value.tools.forEach((tool, index) =>
      validateToolDeclaration(tool, `${path}.tools[${index}]`, dropped, true));
    return;
  }
  // Hosted-search CALL HISTORY (web_search_call) recorded in a rollout by a
  // NATIVE turn: the item documents a tool call the ORIGINAL provider's
  // server executed — the reduced target has neither its state nor results.
  // Unlike a live declaration this is replayed HISTORY, not a capability
  // request, so it cannot be honored and cannot corrupt content either: the
  // transformer treats an unknown item type as a message and skips it (no
  // role → nothing emitted). Admit it with a named audit line; a resumed
  // session keeps working with the search context summarized in text.
  if (type === 'web_search_call') {
    dropped.push(`${path}(web_search_call)`);
    return;
  }
  fail(`${path}.type`, 'is an opaque or unsupported input item type');
}

/**
 * Validate a reduced-profile Responses request. Known fields are shape-checked
 * (a violation fails with `unsupported_capability`); DENIED fields fail; any
 * OTHER top-level field is admitted and its NAME returned so the caller can
 * feed the dropped_field audit — the field itself evaporates at the transform
 * boundary below. Nested shapes stay strict for the same reason as DENIED:
 * silently dropping them corrupts semantics instead of just a knob.
 */
export function validateReducedResponsesRequest(
  body: unknown,
  capabilities: ReducedResponsesCapabilities,
): string[] {
  if (!isRecord(body)) fail('$', 'must be a JSON object');
  const unknownFields: string[] = [];
  for (const field of Object.keys(body)) {
    if (Object.hasOwn(DENIED_TOP_LEVEL_FIELDS, field)) fail(`$.${field}`);
    if (!Object.hasOwn(TOP_LEVEL_FIELDS, field)) unknownFields.push(field);
  }

  if (body.model !== undefined) assertString(body.model, '$.model');
  if (body.instructions !== undefined) assertString(body.instructions, '$.instructions');
  // Newer Responses clients may send `prompt` instead of `instructions`.
  if (body.prompt !== undefined) assertString(body.prompt, '$.prompt');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') fail('$.stream', 'must be a boolean');
  if (
    body.max_output_tokens !== undefined &&
    (!Number.isInteger(body.max_output_tokens) || (body.max_output_tokens as number) <= 0)
  ) {
    fail('$.max_output_tokens', 'must be a positive integer');
  }
  if (body.temperature !== undefined && typeof body.temperature !== 'number') {
    fail('$.temperature', 'must be a number');
  }
  if (body.top_p !== undefined && typeof body.top_p !== 'number') {
    fail('$.top_p', 'must be a number');
  }

  if (body.reasoning !== undefined) {
    if (!isRecord(body.reasoning)) fail('$.reasoning', 'must be an object');
    // `reasoning` is a KNOB container (effort / summary / context / …), not
    // conversation content: an unknown sub-field (codex added
    // `reasoning.context` in the wild) is an ignored knob, so it joins the
    // audit-dropped list instead of 400-ing. Structural containers (input
    // items, tools, tool_choice, text) stay strict — see the policy note
    // above.
    for (const field of Object.keys(body.reasoning)) {
      if (field !== 'effort' && field !== 'summary') unknownFields.push(`reasoning.${field}`);
    }
    if (typeof body.reasoning.effort !== 'string' || !Object.hasOwn(REASONING_EFFORTS, body.reasoning.effort)) {
      fail('$.reasoning.effort', 'is not supported');
    }
    if (
      body.reasoning.summary !== undefined &&
      (typeof body.reasoning.summary !== 'string' || !Object.hasOwn(REASONING_SUMMARIES, body.reasoning.summary))
    ) {
      fail('$.reasoning.summary', 'is not supported');
    }
    // `summary:'auto'` is best-effort ("include summaries if the model
    // produces them") — codex sends it on every reasoning-model turn and must
    // tolerate a target that produces none, so it passes for every target. An
    // explicit 'concise'/'detailed' level is a fidelity demand only
    // summary-preserving targets accept.
    if (
      body.reasoning.summary !== undefined &&
      body.reasoning.summary !== 'auto' &&
      !capabilities.reasoningSummary
    ) {
      fail('$.reasoning.summary');
    }
  }

  if (body.input !== undefined) {
    if (typeof body.input !== 'string') {
      if (!Array.isArray(body.input)) fail('$.input', 'must be text or an array');
      body.input.forEach((item, index) => validateInputItem(item, `$.input[${index}]`, unknownFields));
    }
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) fail('$.tools', 'must be an array');
    body.tools.forEach((tool, index) => validateToolDeclaration(tool, `$.tools[${index}]`, unknownFields));
    // Every declaration hosted/unknown ⇒ the reduced target can execute NONE
    // of the client's tools. Serving that silently returns a model that can
    // only answer in prose — worse than the 400 it replaces. Fail loudly.
    const executable = body.tools.some(
      (tool) => isRecord(tool) && (tool.type === 'function' || tool.type === 'custom'),
    );
    if (body.tools.length > 0 && !executable) {
      fail('$.tools', 'contains only hosted/unsupported tool types; the reduced target could execute none of them');
    }
  }
  if (body.tool_choice !== undefined) validateToolChoice(body.tool_choice, '$.tool_choice');

  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') {
    fail('$.parallel_tool_calls', 'must be a boolean');
  }
  // Only `store:false` (the codex stateless-mode constant) is admissible —
  // `store:true` asks for server-side response storage, which is exactly the
  // native-Responses state the reduced relay replaces with stateless replay.
  if (body.store !== undefined && body.store !== false) {
    fail('$.store', 'requires a native Responses provider (the reduced relay is stateless)');
  }
  if (body.include !== undefined) {
    if (!Array.isArray(body.include) || body.include.some((item) => typeof item !== 'string')) {
      fail('$.include', 'must be an array of strings');
    }
  }
  if (body.prompt_cache_key !== undefined) assertString(body.prompt_cache_key, '$.prompt_cache_key');
  if (body.truncation !== undefined) {
    if (typeof body.truncation !== 'string' || !Object.hasOwn(TRUNCATION_VALUES, body.truncation)) {
      fail('$.truncation', 'must be "auto" or "none"');
    }
  }
  if (body.text !== undefined) {
    if (!isRecord(body.text)) fail('$.text', 'must be an object');
    assertOnlyFields(body.text, TEXT_FIELDS, '$.text');
    if (body.text.verbosity !== undefined) assertString(body.text.verbosity, '$.text.verbosity');
    if (body.text.format !== undefined) {
      const format = body.text.format;
      if (!isRecord(format)) fail('$.text.format', 'must be an object');
      assertOnlyFields(format, TEXT_FORMAT_FIELDS, '$.text.format');
      if (typeof format.type !== 'string' || !Object.hasOwn(TEXT_FORMAT_TYPES, format.type)) {
        fail('$.text.format.type', 'must be "text", "json_object", or "json_schema"');
      }
      // A structured-output contract is SEMANTICS, not a knob: on wires with
      // no counterpart (Anthropic-shaped) the request must fail loudly —
      // silently answering free text where the caller parses JSON corrupts
      // the caller. The plain "text" format is a no-op anywhere.
      if (format.type !== 'text' && !capabilities.textFormat) {
        fail('$.text.format.type', 'requires a target wire with structured-output support');
      }
      if (format.type === 'json_schema' && !isRecord(format.schema)) {
        fail('$.text.format.schema', 'must be an object');
      }
    }
  }
  return unknownFields;
}
