// The schema level this build needs in order to serve traffic.
//
// Readiness answers "may I receive traffic?" — and a process whose migrations
// have not run yet cannot answer queries correctly, so it must not be ready.
// Keeping the constant in code (not in the chart) makes it impossible to
// "deploy the chart with the wrong schema level".
export const REQUIRED_SCHEMA_VERSION = '0002_items_note';
