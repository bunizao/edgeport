// `edgeport doctor`: checks each link of the chain from this machine to the
// browser and says what to do about the first broken one.

import { AGENT_PATH, EDGEPORT_VERSION, EDGE_HEADER, PROTOCOL_VERSION } from './protocol';

export interface DoctorOptions {
  edge?: string;
  secret?: string;
  /** Local origin to check, e.g. http://127.0.0.1:4321. */
  origin?: string;
  fetcher?: typeof fetch;
}

export interface Check {
  check: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface DoctorResult {
  ok: boolean;
  version: string;
  edge?: string;
  checks: Check[];
}

export async function doctor(options: DoctorOptions): Promise<DoctorResult> {
  const fetcher = options.fetcher ?? fetch;
  const checks: Check[] = [];
  const result: DoctorResult = { ok: false, version: EDGEPORT_VERSION, edge: options.edge, checks };
  const add = (check: Check) => (checks.push(check), check.ok);
  const setupFix = 'run: npx @bunizao/edgeport setup --host <hostname>';

  if (!add({ check: 'config', ok: Boolean(options.edge && options.secret), detail: options.edge && options.secret ? `edge ${options.edge}` : `missing ${[!options.edge && 'EDGEPORT_EDGE', !options.secret && 'EDGEPORT_SECRET'].filter(Boolean).join(' and ')}`, fix: setupFix })) {
    return result;
  }
  const edge = new URL(options.edge!);
  const statusUrl = new URL(AGENT_PATH, edge).toString();

  // Does the hostname reach edgeport at all, and is the agent path open?
  let probe: Response;
  try {
    probe = await fetcher(statusUrl, { redirect: 'manual' });
  } catch (error) {
    add({ check: 'edge reachable', ok: false, detail: `${edge.host}: ${error instanceof Error ? error.message : error}`, fix: 'check the hostname and its DNS record, or run setup again' });
    return result;
  }
  const location = probe.headers.get('location') ?? '';
  if (probe.status >= 300 && probe.status < 400 && /cloudflareaccess\.com/.test(location)) {
    add({ check: 'agent path open', ok: false, detail: 'Cloudflare Access intercepts /_edgeport/connect', fix: 'add a Bypass Access application for <host>/_edgeport/connect, or run setup again with --access' });
    return result;
  }
  if (!probe.headers.has(EDGE_HEADER)) {
    add({ check: 'edge reachable', ok: false, detail: `${edge.host} answered ${probe.status} but not from edgeport`, fix: 'route the hostname to the edgeport Worker: run setup again (add --route if the hostname already has a DNS record)' });
    return result;
  }
  add({ check: 'edge reachable', ok: true, detail: `${edge.host} is served by edgeport ${probe.headers.get(EDGE_HEADER)}` });

  // Secret and state
  let status: Response;
  try {
    status = await fetcher(statusUrl, { headers: { authorization: `Bearer ${options.secret}` }, redirect: 'manual' });
  } catch (error) {
    add({ check: 'secret', ok: false, detail: error instanceof Error ? error.message : String(error), fix: 'check the network connection to the edge, then rerun doctor' });
    return result;
  }
  if (status.status === 401) {
    add({ check: 'secret', ok: false, detail: 'the Worker rejects EDGEPORT_SECRET', fix: 'run setup again: it puts the secret from your env file on the Worker' });
    return result;
  }
  const state = (await status.json().catch(() => ({}))) as { ok?: boolean; version?: string; protocol?: number; agentConnected?: boolean; access?: boolean } | null;
  if (!status.ok || state?.ok !== true) {
    add({ check: 'secret', ok: false, detail: `the authenticated edge check returned HTTP ${status.status} or invalid status data`, fix: 'check that the hostname reaches edgeport, then rerun doctor' });
    return result;
  }
  add({ check: 'secret', ok: true, detail: 'the Worker accepts EDGEPORT_SECRET' });
  const compatible = state.version === EDGEPORT_VERSION && state.protocol === PROTOCOL_VERSION;
  add({
    check: 'worker version',
    ok: compatible,
    detail: `Worker ${state.version ?? 'unknown'} (protocol ${state.protocol ?? 'unknown'}), CLI ${EDGEPORT_VERSION} (protocol ${PROTOCOL_VERSION})`,
    fix: compatible ? undefined : 'run setup again to deploy the matching Worker',
  });

  // Is the page itself protected the way the Worker thinks?
  if (state.access) {
    const page = await fetcher(edge.toString(), { redirect: 'manual' }).catch(() => undefined);
    const viaAccess = Boolean(page && page.status >= 300 && page.status < 400 && /cloudflareaccess\.com/.test(page.headers.get('location') ?? ''));
    add({
      check: 'access',
      ok: viaAccess,
      detail: viaAccess ? 'Cloudflare Access asks visitors to sign in' : `no Cloudflare Access sign-in redirect from ${edge.host}${page ? ` (HTTP ${page.status})` : ''}`,
      fix: viaAccess ? undefined : 'add an Access application for the hostname, or run setup again with --access you@example.com',
    });
  } else {
    add({ check: 'access', ok: true, detail: 'off: the preview is public' });
  }

  // Local origin
  if (options.origin) {
    try {
      const local = await fetcher(options.origin, { redirect: 'manual' });
      add({ check: 'dev server', ok: true, detail: `${options.origin} answered ${local.status}` });
    } catch (error) {
      add({ check: 'dev server', ok: false, detail: `${options.origin}: ${error instanceof Error ? error.message : error}`, fix: 'start your dev server first' });
    }
  }

  const connected = state.agentConnected === true;
  add({
    check: 'agent',
    ok: connected,
    detail: connected ? 'an agent is connected' : 'no agent connected yet',
    fix: connected ? undefined : 'start the dev server and run npx @bunizao/edgeport <port>',
  });

  result.ok = checks.every((c) => c.ok);
  return result;
}
