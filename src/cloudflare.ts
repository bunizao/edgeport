// A small Cloudflare API client for `edgeport setup` and `edgeport doctor`.
// Errors carry the API's own codes and a hint about the token permission
// that is most likely missing, so an agent can tell the person exactly what
// to change.

/** Opens the dashboard's token form with every permission setup needs. */
export const TOKEN_URL =
  'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=' +
  encodeURIComponent(
    JSON.stringify([
      { key: 'workers_scripts', type: 'edit' },
      { key: 'workers_routes', type: 'edit' },
      { key: 'dns', type: 'edit' },
      { key: 'zone', type: 'read' },
      { key: 'access', type: 'edit' },
      { key: 'access_acct', type: 'read' },
    ]),
  ) +
  '&accountId=%2A&zoneId=all&name=edgeport';

export class CloudflareError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly codes: number[],
    readonly permission?: string,
  ) {
    super(message);
  }
}

interface Envelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
}

export interface CloudflareOptions {
  token: string;
  fetcher?: typeof fetch;
  base?: string;
}

export class Cloudflare {
  private readonly fetcher: typeof fetch;
  private readonly base: string;

  constructor(private readonly options: CloudflareOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.base = options.base ?? 'https://api.cloudflare.com/client/v4';
  }

  async request<T>(method: string, path: string, body?: unknown, permission?: string): Promise<T> {
    const init: RequestInit = { method, headers: { authorization: `Bearer ${this.options.token}` } };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.body = JSON.stringify(body);
      (init.headers as Record<string, string>)['content-type'] = 'application/json';
    }
    const response = await this.fetcher(`${this.base}${path}`, init);
    let envelope: Envelope<T>;
    try {
      envelope = (await response.json()) as Envelope<T>;
    } catch {
      throw new CloudflareError(`${method} ${path}: HTTP ${response.status}`, response.status, [], permission);
    }
    if (!response.ok || !envelope.success) {
      const errors = envelope.errors ?? [];
      const message = errors.map((e) => `${e.message} [${e.code}]`).join('; ') || `HTTP ${response.status}`;
      throw new CloudflareError(`${method} ${path}: ${message}`, response.status, errors.map((e) => e.code), permission);
    }
    return envelope.result;
  }

  get<T>(path: string, permission?: string): Promise<T> {
    return this.request<T>('GET', path, undefined, permission);
  }
}

/** True when the error looks like a token permission problem rather than bad input. */
export function isPermissionError(error: unknown): error is CloudflareError {
  return (
    error instanceof CloudflareError &&
    (error.status === 403 || error.codes.includes(10000) || error.codes.includes(9109) || /access to the specified resource/i.test(error.message))
  );
}
