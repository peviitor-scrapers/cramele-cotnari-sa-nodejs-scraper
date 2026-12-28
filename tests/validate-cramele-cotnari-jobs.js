/**
 * Cramele Cotnari Job URL Validator
 *
 * Multiple validation modes:
 *   --head      HEAD requests only (fast, default)
 *   --content   GET + body scan (catches HTML soft-404s)
 *   --browser   Playwright headless Chromium (catches JS-rendered 404s)
 *
 * Action flags:
 *   --dry-run   Show invalid jobs but do not delete
 *   --delete    Delete gone jobs from SOLR after listing
 *
 * Only HTTP 404/410 or an expired message on a loaded page counts as gone; see
 * tests/helpers/check-verdict.js. Blocked or failed checks keep the job.
 *
 * Called by .github/workflows/automation-testing.yml on the scheduled run.
 */
import companyConfig from "../scraper/config/company.js";
import { querySOLR, deleteJobByUrl } from "../scraper/api.js";
import { validateByHead, validateByContent, validateByBrowser } from "../scraper/job-validator.js";
import { classifyCheck, logUnknown } from "./helpers/check-verdict.js";
import { isOwnJob } from "../scraper/index.js";

const CIF = companyConfig.id;
const COMPANY = companyConfig.company;

function getTimeout() {
  const idx = process.argv.indexOf("--timeout");
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return parseInt(process.argv[idx + 1], 10);
  }
  return undefined;
}

function getValidator() {
  if (process.argv.includes("--browser")) return validateByBrowser;
  if (process.argv.includes("--content")) return validateByContent;
  return validateByHead;
}

// Some sites answer HEAD with 404 for pages that are live, so a GET has to
// confirm that a job is gone before it can be deleted.
async function checkJob(validate, url, opts) {
  const check = await validate(url, opts);
  if (validate !== validateByHead || classifyCheck(check).verdict !== "gone") return check;
  return validateByContent(url, opts);
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const doDelete = process.argv.includes("--delete");
  const timeout = getTimeout();
  const validate = getValidator();
  const mode = process.argv.includes("--browser") ? "browser" : process.argv.includes("--content") ? "content" : "head";

  console.log(`=== Validating ${COMPANY} (CIF: ${CIF}) | mode: ${mode}${timeout ? ` | timeout: ${timeout}ms` : ""} ===\n`);

  const result = await querySOLR(CIF);
  console.log(`Total jobs in SOLR: ${result.numFound}`);

  if (result.numFound === 0) {
    console.log("No jobs to validate.");
    return;
  }

  const invalid = [];
  const unknown = [];
  for (const job of result.docs) {
    const opts = timeout ? { timeout } : {};
    const check = await checkJob(validate, job.url, opts);
    const { verdict, reason } = classifyCheck(check);
    console.log(`[${check.httpStatus}] ${verdict === "active" ? "OK" : verdict} - ${job.title}`);
    if (verdict === "gone") invalid.push(job);
    if (verdict === "unknown") unknown.push({ job, reason });
  }

  logUnknown(unknown);

  if (invalid.length === 0) {
    console.log(unknown.length > 0 ? "\nNo job is confirmed gone" : "\n✅ All jobs valid");
    return;
  }

  console.log(`\n⚠️ ${invalid.length} invalid jobs found`);
  for (const job of invalid) {
    console.log(`  ${job.title} | ${job.url}`);
  }

  const ours = invalid.filter((job) => isOwnJob(job.url));
  const notOurs = invalid.filter((job) => !isOwnJob(job.url));
  if (notOurs.length > 0) {
    console.log(`\n${notOurs.length} invalid job(s) are not from bestjobs.eu/ejobs.ro/anofm.ro — never touched:`);
    for (const job of notOurs) console.log(`  ${job.title} | ${job.url}`);
  }

  if (dryRun) {
    console.log("(dry run — no deletions performed)");
    return;
  }
  if (doDelete) {
    for (const job of ours) {
      await deleteJobByUrl(job.url);
      console.log(`Deleted: ${job.title}`);
    }
  }
}

export const done = main().catch(err => {
  console.error("Fatal:", err.message);
  process.exit(1);
});