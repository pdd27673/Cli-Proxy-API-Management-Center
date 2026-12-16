import { afterEach, describe, expect, test } from 'bun:test';
import { RespConnection, RespParser, encodeCommand } from '../src/resp';

const enc = new TextEncoder();
const dec = new TextDecoder();

type Sock = { write(data: string | Uint8Array): number };
type Handler = (cmd: string[], sock: Sock) => void;

let server: import('bun').TCPSocketListener<unknown> | null = null;
let conns: RespConnection[] = [];

function startServer(handler: Handler): number {
  const buffers = new WeakMap<object, RespParser>();
  server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data(sock, data) {
        let p = buffers.get(sock);
        if (!p) {
          p = new RespParser();
          buffers.set(sock, p);
        }
        for (const v of p.push(new Uint8Array(data))) {
          if (Array.isArray(v)) handler(v as string[], sock);
        }
      },
    },
  });
  return server!.port;
}

async function open(port: number): Promise<RespConnection> {
  const c = await RespConnection.open('127.0.0.1', port);
  conns.push(c);
  return c;
}

afterEach(() => {
  for (const c of conns) c.close();
  conns = [];
  server?.stop(true);
  server = null;
});

describe('RespParser', () => {
  test('parses simple, error, integer, bulk, nil bulk and nested arrays split across chunks', () => {
    const p = new RespParser();
    const out = [
      ...p.push(enc.encode('+OK\r\n-ERR x\r\n:3\r\n$5\r\nhel')),
      ...p.push(enc.encode('lo\r\n$-1\r\n*2\r\n$1\r\na\r\n$1\r\nb\r\n')),
    ];
    expect(out.length).toBe(6);
    expect(out[0]).toBe('OK');
    expect(out[1]).toBeInstanceOf(Error);
    expect((out[1] as Error).message).toBe('ERR x');
    expect(out[2]).toBe(3);
    expect(out[3]).toBe('hello');
    expect(out[4]).toBeNull();
    expect(out[5]).toEqual(['a', 'b']);
  });

  test('handles a frame split byte by byte and multibyte bulk content', () => {
    const p = new RespParser();
    const bytes = enc.encode('*2\r\n$3\r\néa\r\n*1\r\n:7\r\n');
    const out: unknown[] = [];
    for (const b of bytes) out.push(...p.push(new Uint8Array([b])));
    expect(out).toEqual([['éa', [7]]]);
  });
});

describe('encodeCommand', () => {
  test('encodes AUTH', () => {
    expect(dec.decode(encodeCommand(['AUTH', 'k']))).toBe('*2\r\n$4\r\nAUTH\r\n$1\r\nk\r\n');
  });
});

describe('RespConnection', () => {
  test('auth rejects on -ERR', async () => {
    const port = startServer((_cmd, s) => s.write('-ERR invalid password\r\n'));
    const c = await open(port);
    await expect(c.auth('bad')).rejects.toThrow('ERR invalid password');
  });

  test('auth resolves on +OK', async () => {
    const port = startServer((cmd, s) => {
      expect(cmd).toEqual(['AUTH', 'good']);
      s.write('+OK\r\n');
    });
    const c = await open(port);
    await c.auth('good');
  });

  test('lpop returns bulk strings, and [] on nil', async () => {
    let n = 0;
    const port = startServer((cmd, s) => {
      expect(cmd).toEqual(['LPOP', 'usage', '500']);
      s.write(n++ === 0 ? '*2\r\n$1\r\na\r\n$2\r\nbc\r\n' : '$-1\r\n');
    });
    const c = await open(port);
    expect(await c.lpop('usage', 500)).toEqual(['a', 'bc']);
    expect(await c.lpop('usage', 500)).toEqual([]);
  });

  test('subscribe delivers message payloads', async () => {
    const json = '{"a":1}';
    const port = startServer((cmd, s) => {
      expect(cmd).toEqual(['SUBSCRIBE', 'usage']);
      s.write('*3\r\n$9\r\nsubscribe\r\n$5\r\nusage\r\n:1\r\n');
      s.write(`*3\r\n$7\r\nmessage\r\n$5\r\nusage\r\n$${json.length}\r\n${json}\r\n`);
    });
    const c = await open(port);
    const got: string[] = [];
    const received = new Promise<void>((resolve) => {
      c.subscribe('usage', (p) => {
        got.push(p);
        resolve();
      });
    });
    await received;
    expect(got).toEqual([json]);
  });

  test('onClose fires when the server closes', async () => {
    const port = startServer((_cmd, s) => (s as unknown as { end(): void }).end());
    const c = await open(port);
    const closed = new Promise<void>((r) => c.onClose(r));
    c.lpop('usage', 1).catch(() => {});
    await closed;
  });
});
