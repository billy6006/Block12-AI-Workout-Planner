import 'fake-indexeddb/auto';
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import { closeWorkspaceDb, deleteWorkspaceDb } from '../services/localWorkspace.ts';

afterEach(async () => {
  cleanup();
  if (typeof window !== 'undefined' && typeof window.localStorage?.clear === 'function') {
    window.localStorage.clear();
  }
  window.history.replaceState({}, '', '/');
  await closeWorkspaceDb();
  await deleteWorkspaceDb();
});
