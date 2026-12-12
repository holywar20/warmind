import { defineConfig } from 'vitest/config';

// `npm run test:live` — ONLY the tests that read data a real `warmind-ingest MA` wrote.
// They fail ( never pass vacuously ) when no ingest has run, which is why vitest.config.ts
// excludes the same glob from the default suite. Keep the two globs identical.
export default defineConfig({
  test: {
    include: ['test/**/*-live.test.ts'],
  },
});
