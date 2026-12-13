/// <reference types="bun" />
import { $ } from 'bun';
import { test } from 'bun:test';
import { readdirSync } from 'node:fs';

// Bun 1.2 shares module mocks across test files. Each screen needs a fresh
// React Native and Clerk environment, just like the standalone app suites.
const directory = `${import.meta.dir}/onboarding`;
for (const file of readdirSync(directory).filter((name) => name.endsWith('.tsx'))) {
  test(file, async () => {
    await $`${process.execPath} test ${directory}/${file}`;
  }, 30_000);
}
