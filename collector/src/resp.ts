export type RespValue = string | number | null | Error | RespValue[];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeCommand(args: string[]): Uint8Array {
  const parts: Uint8Array[] = [encoder.encode(`*${args.length}\r\n`)];
  for (const arg of args) {
    const bytes = encoder.encode(arg);
    parts.push(encoder.encode(`$${bytes.length}\r\n`), bytes, encoder.encode('\r\n'));
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

const INCOMPLETE = Symbol('incomplete');
type Parsed = { value: RespValue; next: number } | typeof INCOMPLETE;

export class RespParser {
  private buf: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): RespValue[] {
    if (this.buf.length === 0) {
      this.buf = chunk;
    } else {
      const merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
    }
    const out: RespValue[] = [];
    let pos = 0;
    for (;;) {
      const r = this.parse(pos);
      if (r === INCOMPLETE) break;
      out.push(r.value);
      pos = r.next;
    }
    this.buf = this.buf.slice(pos);
    return out;
  }

  private findCrlf(from: number): number {
    for (let i = from; i + 1 < this.buf.length; i++) {
      if (this.buf[i] === 13 && this.buf[i + 1] === 10) return i;
    }
    return -1;
  }

  private parse(pos: number): Parsed {
    if (pos >= this.buf.length) return INCOMPLETE;
    const type = String.fromCharCode(this.buf[pos]);
    const eol = this.findCrlf(pos + 1);
    if (eol < 0) return INCOMPLETE;
    const line = decoder.decode(this.buf.subarray(pos + 1, eol));
    const next = eol + 2;
    switch (type) {
      case '+':
        return { value: line, next };
      case '-':
        return { value: new Error(line), next };
      case ':':
        return { value: Number(line), next };
      case '$': {
        const len = Number(line);
        if (len < 0) return { value: null, next };
        if (this.buf.length < next + len + 2) return INCOMPLETE;
        const value = decoder.decode(this.buf.subarray(next, next + len));
        return { value, next: next + len + 2 };
      }
      case '*': {
        const count = Number(line);
        if (count < 0) return { value: null, next };
        const items: RespValue[] = [];
        let p = next;
        for (let i = 0; i < count; i++) {
          const r = this.parse(p);
          if (r === INCOMPLETE) return INCOMPLETE;
          items.push(r.value);
          p = r.next;
        }
        return { value: items, next: p };
      }
      default:
        throw new Error(`RESP protocol error: unexpected type byte '${type}'`);
    }
  }
}

type Pending = { resolve: (v: RespValue) => void; reject: (e: Error) => void };

export class RespConnection {
  private parser = new RespParser();
  private pending: Pending[] = [];
  private closeCbs: Array<() => void> = [];
  private onMessage: ((payload: string) => void) | null = null;
  private closed = false;
  private socket!: Awaited<ReturnType<typeof Bun.connect>>;

  private constructor() {}

  static async open(host: string, port: number): Promise<RespConnection> {
    const conn = new RespConnection();
    conn.socket = await Bun.connect({
      hostname: host,
      port,
      socket: {
        data: (_s, data) => conn.handleData(new Uint8Array(data)),
        close: () => conn.handleClose(),
        error: () => conn.handleClose(),
      },
    });
    return conn;
  }

  private handleData(data: Uint8Array): void {
    let values: RespValue[];
    try {
      values = this.parser.push(data);
    } catch (err) {
      this.failAll(err instanceof Error ? err : new Error(String(err)));
      this.close();
      return;
    }
    for (const v of values) {
      if (this.onMessage && this.pending.length === 0) {
        if (Array.isArray(v) && v[0] === 'message' && typeof v[2] === 'string') {
          this.onMessage(v[2]);
        }
        continue;
      }
      const p = this.pending.shift();
      if (p) p.resolve(v);
    }
  }

  private failAll(err: Error): void {
    const list = this.pending;
    this.pending = [];
    for (const p of list) p.reject(err);
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error('connection closed'));
    for (const cb of this.closeCbs) cb();
  }

  private command(args: string[]): Promise<RespValue> {
    if (this.closed) return Promise.reject(new Error('connection closed'));
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.socket.write(encodeCommand(args));
    });
  }

  async auth(key: string): Promise<void> {
    const r = await this.command(['AUTH', key]);
    if (r instanceof Error) throw r;
  }

  async lpop(channel: string, count: number): Promise<string[]> {
    const r = await this.command(['LPOP', channel, String(count)]);
    if (r instanceof Error) throw r;
    if (r === null) return [];
    if (!Array.isArray(r)) throw new Error('unexpected LPOP reply');
    return r.filter((x): x is string => typeof x === 'string');
  }

  async subscribe(channel: string, onMessage: (payload: string) => void): Promise<void> {
    // Install the handler before writing so no push frame is missed; the
    // subscribe confirmation is consumed by the pending resolver.
    const reply = this.command(['SUBSCRIBE', channel]);
    this.onMessage = onMessage;
    const r = await reply;
    if (r instanceof Error) {
      this.onMessage = null;
      throw r;
    }
  }

  onClose(cb: () => void): void {
    if (this.closed) cb();
    else this.closeCbs.push(cb);
  }

  close(): void {
    if (!this.closed) {
      try {
        this.socket.end();
      } catch {
        // ignore
      }
      this.handleClose();
    }
  }
}
