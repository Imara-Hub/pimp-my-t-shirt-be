import { describe, expect, it, vi } from 'vitest';
import { RESEND_TIMEOUT_MS, ResendEmail, ResendSendError, type ResendClient } from './resend.js';

const TO = 'buyer@example.com';
const MESSAGE = {
  id: '65f0c0ffee0000000000abcd',
  to: TO,
  subject: 'Oda imethibitishwa',
  text: 'Asante',
};

function fakeClient(answer: Awaited<ReturnType<ResendClient['emails']['send']>> | Error) {
  const send = vi.fn<ResendClient['emails']['send']>(() =>
    answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer),
  );
  return { client: { emails: { send } } satisfies ResendClient, send };
}

const ok = { data: { id: 'email-1' }, error: null };
const config = { apiKey: 're_test', from: 'Pimp My T-shirt <orders@example.com>' };

describe('ResendEmail', () => {
  it('sends plain text from the configured sender, keyed by the outbox id', async () => {
    const { client, send } = fakeClient(ok);
    await new ResendEmail({ ...config, replyTo: 'help@example.com' }, client).send(MESSAGE);
    expect(send).toHaveBeenCalledOnce();
    const [payload, options] = send.mock.calls[0]!;
    expect(payload).toEqual({
      from: config.from,
      to: TO,
      subject: MESSAGE.subject,
      text: MESSAGE.text,
      replyTo: 'help@example.com',
    });
    expect(options.idempotencyKey).toBe(`outbox-${MESSAGE.id}`);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(RESEND_TIMEOUT_MS).toBe(15_000);
  });

  it('leaves out reply-to and the key when not given', async () => {
    const { client, send } = fakeClient(ok);
    await new ResendEmail(config, client).send({ to: TO, subject: 's', text: 't' });
    const [payload, options] = send.mock.calls[0]!;
    expect(payload).not.toHaveProperty('replyTo');
    expect(options).not.toHaveProperty('idempotencyKey');
  });

  it.each([
    [
      'a refusal',
      { data: null, error: { name: 'rate_limit_exceeded', message: 'x', statusCode: 429 } },
    ],
    [
      'a quota error',
      { data: null, error: { name: 'daily_quota_exceeded', message: 'x', statusCode: 429 } },
    ],
    [
      'a bad sender',
      { data: null, error: { name: 'invalid_from_address', message: 'x', statusCode: 422 } },
    ],
    [
      'no response',
      { data: null, error: { name: 'application_error', message: 'x', statusCode: null } },
    ],
    ['no email id', { data: null, error: null }],
  ])('throws on %s, so the outbox job retries', async (_label, answer) => {
    const { client } = fakeClient(answer);
    await expect(new ResendEmail(config, client).send(MESSAGE)).rejects.toBeInstanceOf(
      ResendSendError,
    );
  });

  it('throws on a network failure', async () => {
    const { client } = fakeClient(new Error(`connect ECONNREFUSED for ${TO}`));
    await expect(new ResendEmail(config, client).send(MESSAGE)).rejects.toMatchObject({
      errorName: 'network_error',
      statusCode: null,
    });
  });

  it('never puts the address, subject, text or Resend message in its error', async () => {
    const { client } = fakeClient({
      data: null,
      error: { name: 'validation_error', message: `bad recipient ${TO}`, statusCode: 422 },
    });
    const err = await new ResendEmail(config, client).send(MESSAGE).catch((e: unknown) => e);
    const text = String((err as Error).message);
    expect(text).toContain('validation_error');
    expect(text).toContain('422');
    for (const secret of [TO, MESSAGE.subject, MESSAGE.text, 'bad recipient', config.apiKey]) {
      expect(text).not.toContain(secret);
    }
  });
});
