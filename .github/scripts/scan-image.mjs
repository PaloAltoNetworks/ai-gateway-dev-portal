#!/usr/bin/env node
// Scans a container image with Trivy and fails on what blocks a release:
//   - any CRITICAL vulnerability, fixed or not;
//   - any HIGH vulnerability that has a fix.
// CI runs it on every pull request, and the release workflow runs it before anything is published.
//
// Exceptions live in .github/vulnerability-exceptions.json, which a pull request changes like any other file:
//   { "vulnerabilities": [ { "id": "CVE-2026-1234", "reason": "why it does not apply or cannot be fixed yet",
//                             "expires": "2027-01-31" } ] }
// Every entry needs an id, a reason and an expiry no more than 90 days out. Once it expires, the vulnerability
// blocks again, so someone has to look at it.
//
//   node .github/scripts/scan-image.mjs IMAGE         check the exceptions, then scan IMAGE (trivy on PATH)
//   node .github/scripts/scan-image.mjs --check       only check the exceptions file
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '.github/vulnerability-exceptions.json';
const MAX_DAYS = 90;

export function checkExceptions(data, today = new Date()) {
  const errors = [], expired = [];
  const list = data?.vulnerabilities;
  if (!Array.isArray(list)) return { errors: [`${FILE} needs a "vulnerabilities" list`], expired, list: [] };
  const day = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  list.forEach((v, i) => {
    const at = `entry ${i + 1}${v?.id ? ` (${v.id})` : ''}`;
    if (typeof v?.id !== 'string' || !/^(CVE-\d{4}-\d{4,}|GHSA(-[0-9a-z]{4}){3})$/.test(v.id)) errors.push(`${at}: "id" must be a CVE or GHSA id`);
    if (typeof v?.reason !== 'string' || v.reason.trim().length < 10) errors.push(`${at}: "reason" must say why it does not block the release`);
    if (typeof v?.expires !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v.expires) || Number.isNaN(Date.parse(v.expires))) {
      errors.push(`${at}: "expires" must be a date, YYYY-MM-DD`);
      return;
    }
    const days = (Date.parse(v.expires) - day) / 86400000;
    if (days > MAX_DAYS) errors.push(`${at}: expires ${v.expires}, more than ${MAX_DAYS} days out`);
    if (days < 0) expired.push(v.id);
  });
  return { errors, expired, list };
}

// Trivy's ignore file (YAML). Dates stay unquoted, so Trivy reads them as dates; JSON strings are valid YAML strings.
export function trivyIgnore(list) {
  return 'vulnerabilities:\n' + list.map(v =>
    `  - id: ${v.id}\n    expired_at: ${v.expires}\n    statement: ${JSON.stringify(v.reason)}\n`).join('');
}

function main() {
  const arg = process.argv[2];
  if (!arg) { console.error('usage: scan-image.mjs IMAGE | --check'); process.exit(2); }
  const { errors, expired, list } = checkExceptions(JSON.parse(readFileSync(join(root, FILE), 'utf8')));
  for (const e of errors) console.log(`::error file=${FILE}::${e}`);
  if (errors.length) process.exit(1);
  for (const id of expired) console.log(`::warning file=${FILE}::${id} has expired and blocks again: fix it, or renew it with a new reason`);
  console.log(`${list.length} exception(s), ${expired.length} expired.`);
  if (arg === '--check') return;

  const ignore = join(mkdtempSync(join(tmpdir(), 'scan-')), 'trivyignore.yaml');
  writeFileSync(ignore, trivyIgnore(list));
  const run = args => execFileSync('trivy', ['image', '--exit-code', '3', '--no-progress', '--ignorefile', ignore, ...args, arg], { stdio: 'inherit' });
  let failed = false;
  for (const [what, args] of [
    ['CRITICAL, fixed or not', ['--severity', 'CRITICAL']],
    ['HIGH with a fix', ['--severity', 'HIGH', '--ignore-unfixed', '--skip-db-update']],
  ]) {
    console.log(`\n== ${what}`);
    try { run(args); } catch (e) {
      if (e.status !== 3) throw e; // 3: vulnerabilities found; anything else is Trivy failing
      console.log(`::error::${arg}: vulnerabilities that block a release (${what}). Update the base image or the package, or add a reviewed exception to ${FILE}.`);
      failed = true;
    }
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
