// What the agent says when something between the browser and the dev server
// does not work: the page a visitor gets, and the line its owner reads.

import { EDGE_HEADER } from './protocol';
import { escapeHtml, statusPage } from './status-page';

/** How the host checks of Vite, Astro and webpack-dev-server answer. */
export const HOST_REFUSED = /Blocked request\. This host|Invalid Host(?:\/Origin)? header/;
/** On every answer given in place of a dev server that is not there. */
export const WAITING_HEADER = 'x-edgeport-waiting';
export const STATUS_LIMIT = 10_000;

/** Connecting to `localhost` fails with one error per address, and an empty message around them. */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.message || (error as NodeJS.ErrnoException).code || error.name;
}

/** Why the edge would not take this agent, or undefined when it would. */
export function explainRefusal(response: Response, host: string): string | undefined {
  if (response.status >= 300 && response.status < 400) {
    return `${host} redirects the agent's address. With Cloudflare Access in front, run edgeport setup with --access`;
  }
  if (!response.headers.has(EDGE_HEADER)) return `${host} answered ${response.status}, but not from edgeport. Run edgeport doctor`;
  if (response.status === 401) return `${host} refuses EDGEPORT_SECRET. Run edgeport setup, or use the secret it was set up with`;
  return undefined;
}

export function waitingPage(label: string, origin: string): string {
  return statusPage({
    title: `[${label}] waiting`,
    heading: 'Waiting for the dev server',
    body:
      `<p>The preview is connected, but nothing answers at <code>${escapeHtml(origin)}</code> on its machine. The dev server may still be starting.</p>` +
      '<p class="wait">This page opens by itself once it answers.</p>',
    waitWhile: WAITING_HEADER,
    everyMs: 1500,
  });
}
