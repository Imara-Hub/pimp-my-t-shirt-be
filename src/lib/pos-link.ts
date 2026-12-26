import { getEnv } from '../config/env.js';

/**
 * True when the shop's POS is connected (POS_API_URL set): products, prices and stock then come from
 * the POS, and products are not created here (printed-on-demand designs excepted).
 */
export const posConnected = (): boolean => Boolean(getEnv().POS_API_URL);
