export function required(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`missing required environment variable: ${name}`);
  }
  return value;
}

export function log(level, msg, extra = {}) {
  // Structured single-line JSON: ready for any log collector later.
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));
}
