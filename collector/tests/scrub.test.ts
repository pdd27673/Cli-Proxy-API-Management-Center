import { describe, expect, test } from 'bun:test';
import { hasControlChars, scrubRecord } from '../src/scrub';

const base = {
  execution_id: 'ex-1',
  request_id: 'rq-1',
  trace_id: 'tr-1',
  timestamp: '2026-12-15T10:00:00.500Z',
  provider: 'codex',
  auth_id: 'a1',
  auth_index: 'idx1',
  model: 'gpt-5',
  endpoint: '/v1/responses',
  latency_ms: 1200,
  ttft_ms: 300,
  failed: false,
  tokens: { input_tokens: 10, output_tokens: 5, cached_tokens: 2, cache_read_tokens: 1 },
};

describe('scrubRecord', () => {
  test('drops sensitive fields everywhere, including raw_json', () => {
    const rec = {
      ...base,
      api_key: 'sk-secretsecretsecret',
      access_token_sha256: 'deadbeefhash',
      client_ip: '1.2.3.4',
      resolved_client_ip: '5.6.7.8',
      x_forwarded_for: '9.9.9.9',
      response_headers: { 'Set-Cookie': ['x'] },
      nested: { api_key: 'inner', keep: 1 },
    };
    const e = scrubRecord(rec)!;
    expect(e).not.toBeNull();
    for (const k of [
      'api_key',
      'access_token_sha256',
      'client_ip',
      'resolved_client_ip',
      'x_forwarded_for',
      'response_headers',
    ]) {
      expect(k in e).toBe(false);
      expect(e.raw_json).not.toContain(k);
    }
    expect(e.raw_json).not.toContain('secretsecret');
    expect(e.raw_json).not.toContain('1.2.3.4');
    expect(JSON.parse(e.raw_json).nested.keep).toBe(1);
  });

  test('truncates fail.body to 2048 bytes and redacts token-shaped strings', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl';
    const body =
      `bad key sk-abcdef1234567890XYZ jwt ${jwt} hdr Bearer abc.def-123 ` + 'é'.repeat(5000);
    const e = scrubRecord({
      ...base,
      failed: true,
      fail: { status_code: 429, body, code: 'rate', retry_after_ns: 5_000_000_000 },
    })!;
    expect(new TextEncoder().encode(e.fail_body!).length).toBeLessThanOrEqual(2048);
    expect(e.fail_body).toContain('[redacted]');
    for (const s of ['sk-abcdef', 'eyJhbG', 'abc.def-123']) {
      expect(e.fail_body).not.toContain(s);
      expect(e.raw_json).not.toContain(s);
    }
    expect(e.fail_status).toBe(429);
    expect(e.fail_code).toBe('rate');
    expect(e.retry_after_ms).toBe(5000);
    expect(e.failed).toBe(1);
  });

  test('maps fields and converts timestamp to epoch ms', () => {
    const e = scrubRecord(base)!;
    expect(e.ts).toBe(Date.parse('2026-12-15T10:00:00.500Z'));
    expect(e.input_tokens).toBe(10);
    expect(e.cache_read_tokens).toBe(1);
    expect(e.ttft_ms).toBe(300);
    expect(e.failed).toBe(0);
  });

  test('tolerates missing ttft_ms/cost_details and unknown fields', () => {
    const rest: Partial<typeof base> = { ...base };
    delete rest.ttft_ms;
    const e = scrubRecord({ ...rest, brand_new_field: { a: 1 } })!;
    expect(e.ttft_ms).toBeNull();
    expect(e.cost_details_json).toBeNull();
    expect(e.alias).toBeNull();
    expect(JSON.parse(e.raw_json).brand_new_field).toEqual({ a: 1 });
  });

  test('returns null for unusable input', () => {
    expect(scrubRecord(null)).toBeNull();
    expect(scrubRecord('x')).toBeNull();
    expect(scrubRecord({ ...base, execution_id: '' })).toBeNull();
    expect(scrubRecord({ ...base, timestamp: 'nope' })).toBeNull();
  });
});

describe('user_agent sanitising', () => {
  test('caps at 200 chars and strips control chars', () => {
    const rec = scrubRecord({ ...base, user_agent: 'ua\n\x07' + 'x'.repeat(500) })!;
    expect(rec.user_agent!.length).toBe(200);
    expect(hasControlChars(rec.user_agent!)).toBe(false);
  });
});

import { redactEmails as redactEmailsShared, scrubFailBody as scrubBody } from '../src/scrub';
import { test as emailTest, expect as emailExpect } from 'bun:test';
emailTest('fail bodies redact email addresses', () => {
  emailExpect(scrubBody('account jane@example.com is out')).toBe('account [email] is out');
  emailExpect(redactEmailsShared('a@b.co, c.d@e.org')).toBe('[email], [email]');
});
