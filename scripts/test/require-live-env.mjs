// Guard for `npm run test:live`: an all-skipped run exits 0 and reads like a pass, so fail
// loudly when the endpoint variables are missing.
const missing = ["KNIGHT_TEST_LOCAL_MODEL_URL", "KNIGHT_TEST_LOCAL_MODEL"].filter((k) => !process.env[k]);
if (missing.length > 0) {
  console.error(`test:live needs ${missing.join(" and ")} set (see packages/pi-knight/docs/LOCAL-MODELS.md); refusing to report an all-skipped run as a pass.`);
  process.exit(1);
}
