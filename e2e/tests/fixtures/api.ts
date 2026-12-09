import { test as base, expect } from '@playwright/test';
import { provisionStore, type ProvisionedStore, type ProvisionOptions } from '../../lib/platform.js';
import { readState, type StackState } from '../../lib/state.js';

export { expect };

interface Fixtures {
  stack: StackState;
  provision: (options?: ProvisionOptions) => Promise<ProvisionedStore>;
}

/** Like the storefront `test`, but without a browser page (API-level specs). */
export const test = base.extend<Fixtures>({
  // eslint-disable-next-line no-empty-pattern
  stack: async ({}, use) => {
    await use(readState());
  },
  provision: async ({ stack }, use) => {
    await use((options) => provisionStore(stack, options));
  },
});
