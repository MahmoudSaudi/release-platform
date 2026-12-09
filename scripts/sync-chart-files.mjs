import { cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Helm can only read files inside the chart directory, so the migration SQL
 * must be copied in before rendering. Copying (instead of duplicating by hand)
 * keeps docker compose and the cluster on one source of truth.
 */
const source = resolve('db/migrations');
const target = resolve('deploy/helm/platform/files/migrations');

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });

const files = readdirSync(source)
  .filter((file) => file.endsWith('.sql'))
  .sort();

if (files.length === 0) {
  console.error(`no .sql files found in ${source}`);
  process.exit(1);
}

for (const file of files) {
  cpSync(resolve(source, file), resolve(target, file));
}

console.log(`synced ${files.length} migration(s) from db/migrations into the chart`);
