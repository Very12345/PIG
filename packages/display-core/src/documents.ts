import { z } from 'zod';
import { PigException } from '@pig/contract';

export const MAX_DOCUMENT_CONTENT_CHARS = 512 * 1024;

export const DisplayDocumentMimeSchema = z.enum(['text/plain', 'text/markdown']);
export type DisplayDocumentMime = z.infer<typeof DisplayDocumentMimeSchema>;

export const DisplayDocumentPatchOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('insert'), offset: z.number().int().min(0), text: z.string() }).strict(),
  z.object({ op: z.literal('delete'), start: z.number().int().min(0), end: z.number().int().min(0) }).strict(),
  z.object({ op: z.literal('replace'), start: z.number().int().min(0), end: z.number().int().min(0), text: z.string() }).strict(),
]);
export type DisplayDocumentPatchOp = z.infer<typeof DisplayDocumentPatchOpSchema>;

export const DisplayDocumentSchema = z.object({
  documentId: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/),
  title: z.string().min(1).max(200),
  mimeType: DisplayDocumentMimeSchema,
  content: z.string(),
  contentSha256: z.string().length(64),
  rev: z.number().int().min(1),
  status: z.enum(['open', 'closed']),
  targetScreens: z.array(z.string().min(1).max(80)),
  sourceNodeId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict();

export type DisplayDocument = z.infer<typeof DisplayDocumentSchema>;

export function applyDisplayDocumentOps(
  baseContent: string,
  rawOps: unknown,
  maxChars: number = MAX_DOCUMENT_CONTENT_CHARS,
): string {
  if (!Array.isArray(rawOps) || rawOps.length === 0 || rawOps.length > 500) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'ops must be a non-empty array of at most 500 patch operations', { retryable: false });
  }
  let working = String(baseContent ?? '');
  rawOps.forEach((raw, index) => {
    const parsed = DisplayDocumentPatchOpSchema.safeParse(raw);
    if (!parsed.success) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Invalid document patch op at index ${index}`, { retryable: false });
    }
    const op = parsed.data;
    let start = 0;
    let end = 0;
    let insertText = '';
    if (op.op === 'insert') {
      start = op.offset;
      end = op.offset;
      insertText = op.text;
    } else {
      start = op.start;
      end = op.end;
      if (end < start) {
        throw new PigException('PIG_INVALID_ARGUMENT', `Patch op ${index} has end < start`, { retryable: false });
      }
      if (op.op === 'replace') insertText = op.text;
    }
    if (start > end || end > working.length) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Patch op ${index} range [${start}, ${end}) out of bounds for content length ${working.length}`, {
        retryable: false,
        details: { reason: 'patch_range_out_of_bounds', opIndex: index, start, end, contentLength: working.length },
      });
    }
    working = working.slice(0, start) + insertText + working.slice(end);
    if (working.length > maxChars) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Patch result exceeds max document characters (${maxChars})`, {
        retryable: false,
        details: { reason: 'document_max_chars_exceeded', maxChars },
      });
    }
  });
  return working;
}
