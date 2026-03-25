#!/usr/bin/env node

import { executeApprovedLease, parseHelperArgs } from "../src/helper.mjs";

async function main() {
  const { leaseId } = parseHelperArgs(process.argv.slice(2));
  const exitCode = await executeApprovedLease({ leaseId });
  process.exitCode = Number.isInteger(exitCode) ? exitCode : 1;
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[openclaw-lease-broker-helper] ${message}\n`);
  process.exitCode = 1;
});
