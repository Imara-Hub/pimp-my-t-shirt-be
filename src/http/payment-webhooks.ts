import type { RequestHandler } from 'express';
import { handleWebhook } from '../modules/payments/service.js';

/** POST /webhooks/payments/:provider. The body is the raw Buffer (webhooks router). */
export const paymentWebhookHandler: RequestHandler = async (req, res) => {
  const provider = typeof req.params.provider === 'string' ? req.params.provider : '';
  const result = await handleWebhook(provider, req.body as Buffer, req.headers);
  res.status(result.status).json(result.body);
};
