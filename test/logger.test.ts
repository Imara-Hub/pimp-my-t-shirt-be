import { Writable } from 'node:stream';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { REDACT_PATHS } from '../src/lib/logger.js';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  const log = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, stream);
  return { log, output: () => lines.join('') };
}

describe('log redaction (rule 12)', () => {
  it('hides passwords, tokens, OTPs, phone numbers and auth headers', () => {
    const { log, output } = capture();
    log.info(
      {
        password: 'pw-top',
        input: { password: 'pw-nested', phone: '+255712345678', smsCode: '48213' },
        accessToken: 'acc-tok',
        refreshToken: 'ref-tok',
        otp: '99887',
        req: { headers: { authorization: 'Bearer abc.def', cookie: 'rt=xyz' } },
      },
      'sensitive',
    );
    const text = output();
    for (const secret of [
      'pw-top',
      'pw-nested',
      '+255712345678',
      '48213',
      'acc-tok',
      'ref-tok',
      '99887',
      'abc.def',
      'rt=xyz',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('[REDACTED]');
  });

  it('keeps error codes visible', () => {
    const { log, output } = capture();
    log.error({ err: { code: 'OUT_OF_STOCK' } }, 'failed');
    expect(output()).toContain('OUT_OF_STOCK');
  });
});
