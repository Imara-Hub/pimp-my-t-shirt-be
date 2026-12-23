import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export interface RequestStore {
  requestId: string;
}

export const requestStorage = new AsyncLocalStorage<RequestStore>();

const SAFE_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Reuses a well-formed incoming X-Request-Id (e.g. from a proxy), otherwise makes a new one. */
export function resolveRequestId(incoming: string | undefined): string {
  return incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
}

export function currentRequestId(): string | undefined {
  return requestStorage.getStore()?.requestId;
}
