// Test stand-in for `vespiary exec-wrapper --job <id> --home <dir>` (the CLI belongs to another slice).
import { runExecWrapper } from "../../src/executor/wrapper.js";

const [jobId = "", home = ""] = process.argv.slice(2);
const code = await runExecWrapper({ jobId, home });
process.exitCode = code;
