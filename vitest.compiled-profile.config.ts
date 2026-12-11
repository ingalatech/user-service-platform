import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { COMPILED_CONFIG_DEFINE_NAME, LOCAL_PROFILE } from './src/config/index.js';
import { defineConfig } from 'vitest/config';

const root = dirname(fileURLToPath(import.meta.url));
const d1Migrations = await readD1Migrations(join(root, 'drizzle'));
const consumerOrigin = 'https://compiled-consumer.fixture.test';
const compiledProfile = {
  ...LOCAL_PROFILE,
  AUTH_GOOGLE_ENABLED: 'false',
  AUTH_GOOGLE_CLIENT_ID: '1234567890-compiled.apps.googleusercontent.com',
  AUTH_GOOGLE_REDIRECT_ENABLED: 'true',
  AUTH_GOOGLE_REDIRECT_URI: 'https://compiled-identity.fixture.test/v1/auth/google/callback',
  AUTH_GOOGLE_CONSUMER_REDIRECTS: JSON.stringify({
    [consumerOrigin]: `${consumerOrigin}/auth/complete`,
  }),
  AUTH_CONSUMER_ORIGINS: consumerOrigin,
};

export default defineConfig({
  define: {
    [COMPILED_CONFIG_DEFINE_NAME]: JSON.stringify(compiledProfile),
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: { bindings: { TEST_MIGRATIONS: d1Migrations } },
    }),
  ],
  test: {
    include: ['test/compiled-profile/**/*.test.ts'],
  },
});
