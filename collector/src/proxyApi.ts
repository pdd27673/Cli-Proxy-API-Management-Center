/** Minimal Management API client. Paths are relative to `/v8/management`. Never logs the key. */
export const PROXY_API_TIMEOUT_MS = 10_000;

export class ProxyApi {
  readonly #key: string;

  constructor(
    private readonly base: string,
    key: string,
    private readonly fetchImpl: typeof fetch = fetch
  ) {
    this.#key = key;
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    const url = `${this.base.replace(/\/+$/, '')}/v8/management${path.startsWith('/') ? '' : '/'}${path}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.#key}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.fetchImpl(url, {
      method,
      headers,
      signal: AbortSignal.timeout(PROXY_API_TIMEOUT_MS),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path} failed: ${res.status}`);
    return res;
  }

  async get<T>(path: string): Promise<T> {
    return (await (await this.request('GET', path)).json()) as T;
  }

  async post<T>(path: string, body: unknown): Promise<T> {
    return (await (await this.request('POST', path, body)).json()) as T;
  }

  async patch<T>(path: string, body: unknown): Promise<T> {
    return (await (await this.request('PATCH', path, body)).json()) as T;
  }

  async getText(path: string): Promise<string> {
    return (await this.request('GET', path)).text();
  }
}
