// Messages from the preview panel to the agent.
//
// A message ends up in front of an AI agent that can run commands, so who may
// send one matters more than for anything else the panel does:
// - Only a person Cloudflare Access has verified can send. Without Access the
//   preview is public, and anyone with the URL could talk to the agent.
// - Only the panel itself: the request must be a same-origin JSON POST with a
//   custom header, so another site cannot forge one with the person's cookies.
// - Every message carries the verified email, is capped in size and rate, and
//   is delivered only when the agent asks for it (`edgeport inbox`). The agent
//   is told to treat it as a request from that person, not as a command.
// Scripts on the previewed page share its origin and can still send; they are
// the project's own code, and the sender is still the verified person.

export interface InboxMessage {
  id: string;
  text: string;
  at: string;
  from: string;
  /** When the agent read it. */
  read?: string;
}

export const INBOX_MAX_LENGTH = 1_000;
export const INBOX_KEEP = 50;
export const INBOX_RATE = { count: 10, windowMs: 60_000 };
export const INBOX_HEADER = 'x-edgeport-panel';

export type Accepted = { ok: true; message: InboxMessage } | { ok: false; status: number; error: string };

/** Who may send from the panel; the panel shows `reason` when nobody can. */
export function composeState(accessOn: boolean, email: string | null): { enabled: boolean; from?: string; reason?: string } {
  if (!accessOn) return { enabled: false, reason: 'Messages need Cloudflare Access: run edgeport setup --access <you@example.com>' };
  if (!email) return { enabled: false, reason: 'Access did not report an email for this sign-in' };
  return { enabled: true, from: email };
}

/** Validates a panel POST and builds the message to store. Pure: the caller stores it. */
export async function acceptPanelMessage(
  request: Request,
  options: { accessOn: boolean; inbox: InboxMessage[]; now?: number },
): Promise<Accepted> {
  const url = new URL(request.url);
  if (request.method !== 'POST') return { ok: false, status: 405, error: 'POST only' };
  const compose = composeState(options.accessOn, request.headers.get('x-edgeport-access-email'));
  if (!compose.enabled) return { ok: false, status: 403, error: compose.reason! };
  const site = request.headers.get('sec-fetch-site');
  if (request.headers.get('origin') !== url.origin || (site && site !== 'same-origin') || request.headers.get(INBOX_HEADER) !== '1') {
    return { ok: false, status: 403, error: 'messages are only accepted from the preview panel' };
  }
  if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) return { ok: false, status: 415, error: 'expected JSON' };

  const body = (await request.json().catch(() => ({}))) as { text?: unknown };
  const text = typeof body.text === 'string' ? cleanText(body.text) : '';
  if (!text) return { ok: false, status: 400, error: 'expected {"text": "..."}' };
  if (text.length > INBOX_MAX_LENGTH) return { ok: false, status: 413, error: `keep it under ${INBOX_MAX_LENGTH} characters` };

  const now = options.now ?? Date.now();
  const recent = options.inbox.filter((m) => now - Date.parse(m.at) < INBOX_RATE.windowMs).length;
  if (recent >= INBOX_RATE.count) return { ok: false, status: 429, error: 'too many messages; wait a minute' };

  return { ok: true, message: { id: crypto.randomUUID().slice(0, 8), text, at: new Date(now).toISOString(), from: compose.from! } };
}

/** Drops control characters (keeping newlines and tabs) and trims. */
export function cleanText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim();
}

/** Marks unread messages read; returns what was unread and the updated inbox. */
export function takeUnread(inbox: InboxMessage[], now = Date.now()): { unread: InboxMessage[]; inbox: InboxMessage[] } {
  const at = new Date(now).toISOString();
  const unread = inbox.filter((m) => !m.read);
  return { unread, inbox: inbox.map((m) => (m.read ? m : { ...m, read: at })) };
}
