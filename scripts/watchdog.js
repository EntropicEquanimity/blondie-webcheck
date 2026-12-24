// Loaded into each test file's process: a file that hangs fails instead of lasting for ever.
// Node 20.10 has no flag for this.
const LIMIT_MS = Number(process.env.TEST_FILE_LIMIT_MS) || 15 * 60_000;

if (process.argv[1]?.endsWith('.test.js')) {
  setTimeout(() => {
    console.error(`${process.argv[1]} did not end within ${LIMIT_MS / 1000} s. Something is still open.`);
    process.exit(1);
  }, LIMIT_MS).unref();
}
