#!/usr/bin/env node
import { run } from "../src/cli/index.js";

try {
  await run(process.argv);
} catch (error) {
  console.error(`vespiary: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
