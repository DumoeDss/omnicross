/**
 * anthropicTranslateBodyPrep — the async content-block pre-pass for the
 * TRANSLATE path (`claude-api-transform-fidelity`, R7 / design D3).
 *
 * Runs ONLY on the `!plan.sameFormat` branch of the built-in messages handler,
 * BEFORE the pipeline: the decoder is a synchronous pure function with no
 * budget/HTTP semantics, so the heavy or error-shaped work happens here where
 * async extraction + a `res` to answer are available.
 *
 *  - `document` blocks (base64 PDF): text extracted → the block is REPLACED IN
 *    PLACE by a `{type:'text'}` block carrying the text (plus a provenance
 *    note). Extraction failure (no text layer / over budget / low quality /
 *    non-base64 or non-PDF source) throws {@link DocumentNotSupportedError} →
 *    the caller answers an explicit 400 with the stable code in the message.
 *  - `search_result` / `container_upload` blocks: no cross-wire
 *    representation → {@link UnsupportedContentBlockError} → explicit 400.
 *  - Both rules apply INSIDE a `tool_result` as well as at message level:
 *    Read hands back a PDF as a `document` nested in the result, and the
 *    decoder rejects that block wherever it sits.
 *  - `tool_addition` / `tool_removal` blocks in a `system` turn inside
 *    `messages` — Claude Code's mid-conversation tool changes
 *    (`mid-conversation-tool-changes-2026-07-01`), against a `tools` list that
 *    only partially names them. No other wire has the concept, so they are
 *    FOLDED INTO `tools`: a translated request declares the set the
 *    conversation ends on, nothing deferred, and each block becomes a text
 *    note ({@link ConversationToolSet}).
 *  - System prompts (the top-level `system`, and `system` turns inside
 *    `messages`) otherwise carry text on every wire → any other block type is
 *    an explicit 400 naming it.
 *
 * The same-format path NEVER runs this (byte-verbatim moat); documents there
 * relay untouched. In-place mutation is safe: the verbatim `rawBody` is a
 * separate string, and on translate paths the mutated object is exactly what
 * the decoder consumes.
 *
 * @module provider-proxy/ingress/anthropicTranslateBodyPrep
 */

import { extractPdfText } from './anthropicPdfText';

/** A `document` block the route cannot carry across the wire (explicit 400). */
export class DocumentNotSupportedError extends Error {
  readonly code = 'document_not_supported_on_route' as const;
  readonly reason: string;
  constructor(reason: string, detail?: string) {
    super(
      `document block not supported on this route (${reason}${detail ? `: ${detail}` : ''})`,
    );
    this.name = 'DocumentNotSupportedError';
    this.reason = reason;
  }
}

/** A content block type with no cross-wire representation (explicit 400). */
export class UnsupportedContentBlockError extends Error {
  readonly code = 'unsupported_content_block' as const;
  readonly blockType: string;
  constructor(blockType: string) {
    super(
      `content block type '${blockType}' is not supported on translated routes; it cannot be forwarded and was not silently dropped`,
    );
    this.name = 'UnsupportedContentBlockError';
    this.blockType = blockType;
  }
}

/**
 * Prepare a parsed Anthropic request body for the translate pipeline (see the
 * module doc). Returns the same object (mutated in place). Throws the typed
 * errors above on unsupported content — the caller maps them to a 400.
 */
export async function prepareAnthropicTranslateBody(
  body: Record<string, unknown>,
  pdfBudgetMs?: number,
): Promise<Record<string, unknown>> {
  const system = body['system'];
  if (Array.isArray(system)) assertTextOnlyBlocks(system);

  const messages = body['messages'];
  if (!Array.isArray(messages)) return body;

  const toolSet = new ConversationToolSet(body['tools']);
  const kept: unknown[] = [];
  for (const message of messages) {
    if (!isRecord(message)) {
      kept.push(message);
    } else if (!Array.isArray(message.content)) {
      kept.push(message);
    } else if (message.role !== 'system') {
      await prepareContentBlocks(message.content, pdfBudgetMs);
      kept.push(message);
    } else {
      const folded = foldToolChanges(message.content, toolSet);
      assertTextOnlyBlocks(folded);
      await prepareContentBlocks(folded, pdfBudgetMs);
      // A turn that only named tools this request never declared says nothing now.
      if (folded.length > 0) {
        message.content = folded;
        kept.push(message);
      }
    }
  }
  if (kept.length !== messages.length) body['messages'] = kept;
  if (toolSet.changed) body['tools'] = toolSet.definitions();
  return body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** A system prompt is text on every wire: any other block is an explicit 400. */
function assertTextOnlyBlocks(blocks: unknown[]): void {
  for (const block of blocks) {
    if (!isRecord(block)) continue;
    if (block.type !== 'text') throw new UnsupportedContentBlockError(String(block.type ?? 'untyped'));
  }
}

/**
 * The tool set a conversation ENDS on. `tool_addition` either carries its own
 * definition (by value) or names one the request's `tools` already declared
 * (by reference); a removed tool stays `known` so a later addition by
 * reference can bring it back.
 */
class ConversationToolSet {
  /** Definitions in declaration order, by name — including tools since removed. */
  private readonly known = new Map<string, Record<string, unknown>>();
  private readonly present = new Set<string>();
  changed = false;

  constructor(tools: unknown) {
    for (const tool of Array.isArray(tools) ? tools : []) {
      if (isRecord(tool) && typeof tool.name === 'string' && tool.name) {
        this.known.set(tool.name, tool);
        this.present.add(tool.name);
      }
    }
  }

  /** Returns the tool's name, or undefined for a reference nothing declared. */
  add(tool: Record<string, unknown> | undefined): string | undefined {
    const inline = tool?.definition;
    const definition = isRecord(inline) ? inline : undefined;
    const name = definition?.name ?? tool?.name;
    if (typeof name !== 'string' || !name) return undefined;
    if (!definition && !this.known.has(name)) return undefined;
    if (definition) this.known.set(name, definition);
    this.present.add(name);
    this.changed = true;
    return name;
  }

  /** Returns the tool's name, or undefined when it was not declared at all. */
  remove(tool: Record<string, unknown> | undefined): string | undefined {
    const name = tool?.name;
    if (typeof name !== 'string' || !name || !this.present.delete(name)) return undefined;
    this.changed = true;
    return name;
  }

  definitions(): Array<Record<string, unknown>> {
    return [...this.known]
      .filter(([name]) => this.present.has(name))
      .map(([, definition]) => definition);
  }
}

/**
 * Replace a `system` turn's tool-change blocks with text notes, folding them
 * into `toolSet`. A change naming a tool this request never declared cannot be
 * served on a translated wire, and a note would only invite a call to it —
 * dropped.
 */
function foldToolChanges(blocks: unknown[], toolSet: ConversationToolSet): unknown[] {
  return blocks.flatMap((block) => {
    if (!isRecord(block)) return [block];
    const tool = isRecord(block.tool) ? block.tool : undefined;
    if (block.type === 'tool_addition') {
      const name = toolSet.add(tool);
      return name ? [{ type: 'text', text: `[Tool added: ${name}]` }] : [];
    }
    if (block.type === 'tool_removal') {
      const name = toolSet.remove(tool);
      return name ? [{ type: 'text', text: `[Tool removed: ${name}]` }] : [];
    }
    return [block];
  });
}

/** Prepare one block array in place: a message's blocks, or a `tool_result`'s. */
async function prepareContentBlocks(
  blocks: unknown[],
  pdfBudgetMs: number | undefined,
): Promise<void> {
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!isRecord(block)) continue;

    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      await prepareContentBlocks(block.content, pdfBudgetMs);
    } else if (block.type === 'document') {
      blocks[i] = await prepareDocumentBlock(block, pdfBudgetMs);
    } else if (block.type === 'search_result' || block.type === 'container_upload') {
      throw new UnsupportedContentBlockError(String(block.type));
    }
  }
}

async function prepareDocumentBlock(
  block: Record<string, unknown>,
  pdfBudgetMs: number | undefined,
): Promise<Record<string, unknown>> {
  const source = block['source'] as Record<string, unknown> | undefined;
  const mediaType = source?.['media_type'];
  const data = source?.['data'];
  if (
    !source ||
    source['type'] !== 'base64' ||
    mediaType !== 'application/pdf' ||
    typeof data !== 'string'
  ) {
    throw new DocumentNotSupportedError(
      'no-text-layer',
      typeof mediaType === 'string' && mediaType !== 'application/pdf'
        ? `media type ${mediaType}`
        : 'source must be a base64 application/pdf',
    );
  }

  const extraction = extractPdfText(data, pdfBudgetMs);
  if ('reason' in extraction) {
    throw new DocumentNotSupportedError(extraction.reason);
  }

  // A text block replacing the document: the extracted text plus a provenance
  // note so the model knows what this blob is.
  const title = typeof block['title'] === 'string' ? block['title'] : 'untitled document';
  return {
    type: 'text',
    text: `[document: ${title}]\n${extraction.text}`,
  };
}
