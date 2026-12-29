import { EventSchema } from '@ag-ui/core/schemas';

/** Validate a single event against the official @ag-ui/core@1.0.7 EventSchema. */
export function validateAgUiEvent(event: unknown): { ok: boolean; errors?: string[]; data?: unknown } {
  const res = EventSchema.safeParse(event);
  if (res.success) return { ok: true, data: res.data };
  return {
    ok: false,
    errors: res.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).slice(0, 10),
  };
}
