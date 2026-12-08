import { required } from './util.js';

export const config = {
  port: Number(process.env.PORT ?? 3000),
  env: process.env.APP_ENV ?? 'local',
  version: process.env.APP_VERSION ?? '0.0.0',
  gitSha: process.env.GIT_SHA ?? 'unknown',
  imageDigest: process.env.IMAGE_DIGEST ?? null,
  databaseUrl: required('DATABASE_URL'),
  // Bounded drain window. Must stay below the orchestrator's grace period.
  shutdownTimeoutMs: Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 15000),
};
