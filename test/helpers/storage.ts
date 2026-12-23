import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LocalStorage, setStorage } from '../../src/providers/storage/index.js';

/** Points storage at a fresh temp folder for this test file. Links use http://127.0.0.1. */
export async function useTempStorage(): Promise<LocalStorage> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pmt-storage-'));
  const storage = new LocalStorage(dir, 'http://127.0.0.1');
  setStorage(storage);
  return storage;
}

export async function removeTempStorage(storage: LocalStorage): Promise<void> {
  setStorage(undefined);
  await rm(storage.root, { recursive: true, force: true });
}

/** The path and query of a storage link, for supertest (which needs a path, not a full URL). */
export const pathOf = (url: string) => {
  const u = new URL(url);
  return `${u.pathname}${u.search}`;
};
