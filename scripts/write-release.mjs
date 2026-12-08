import { writeFileSync } from 'node:fs';

const clean = (value, fallback = null) => {
  const text = String(value ?? '').trim();
  return text.length > 0 ? text : fallback;
};

const manifest = {
  version: clean(process.env.VERSION, '0.0.0').replace(/^v/, ''),
  commit: clean(process.env.GITHUB_SHA, 'unknown'),
  generatedAt: new Date().toISOString(),
  images: {
    api: clean(process.env.API_REF),
    worker: clean(process.env.WORKER_REF),
    web: clean(process.env.WEB_REF),
  },
};

writeFileSync('release.json', `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest, null, 2));
