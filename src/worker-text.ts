/**
 * Panel messages become instructions for a coding agent: drop control and
 * bidirectional-override characters, which can make what a person sees
 * differ from what the agent reads.
 */
export function cleanText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .trim()
    .slice(0, 2000);
}

/** What the panel attaches to a message so the agent knows where the person was looking. */
export interface PanelContext {
  page?: string;
  viewport?: string;
  element?: { selector: string; text?: string; html?: string };
  errors?: string[];
}

function clip(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = cleanText(value).slice(0, max);
  return text || undefined;
}

/** Keep only known, bounded, cleaned fields: anything else a browser sends is dropped. */
export function cleanContext(value: unknown): PanelContext | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const context: PanelContext = {};
  const page = clip(raw.page, 300);
  if (page?.startsWith('/')) context.page = page;
  const viewport = clip(raw.viewport, 20);
  if (viewport && /^\d{2,5}[×x]\d{2,5}$/.test(viewport)) context.viewport = viewport;
  if (raw.element && typeof raw.element === 'object') {
    const el = raw.element as Record<string, unknown>;
    const selector = clip(el.selector, 300);
    if (selector) context.element = { selector, text: clip(el.text, 200), html: clip(el.html, 600) };
  }
  if (Array.isArray(raw.errors)) {
    const errors = raw.errors.map((e) => clip(e, 500)).filter((e): e is string => Boolean(e)).slice(0, 5);
    if (errors.length) context.errors = errors;
  }
  return Object.keys(context).length ? context : undefined;
}

/** A pairing redirect target: a path on this host, never another origin. */
export function safeNext(value: string | null): string {
  return value && /^\/(?![\/\\])[^\s]*$/.test(value) ? value.slice(0, 500) : '/';
}
