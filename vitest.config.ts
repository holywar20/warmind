import { configDefaults, defineConfig } from 'vitest/config';

// The default run ( `npm run test` ) is the unit suite: it must pass on a freshly migrated,
// never-ingested database. Tests that read what a real ingest left behind are named
// `*-live.test.ts` and run only under `npm run test:live` ( vitest.live.config.ts, which
// includes exactly this glob — keep the two identical ).
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'test/**/*-live.test.ts'],
  },
});
