/**
 * saas-3.1 — run this test process in UTC, like production (Railway) and CI.
 *
 * Imported FIRST by the tool contract tests. node-pg parses DATE columns at process-local
 * midnight, so a snapshot recorded on a laptop in America/Bogota would differ from one recorded
 * in CI. Setting TZ before any query runs makes the snapshots identical everywhere, and it is the
 * time zone the code really runs in.
 */
process.env.TZ = 'UTC';
