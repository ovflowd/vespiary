// Test stand-in for `vespiary exec-wrapper --socket` as vespiary-agent@.service runs it: the connection is fd 0.
import { serveAgentRequest } from "../../src/executor/isolation.js";

const [home = ""] = process.argv.slice(2);
process.exitCode = await serveAgentRequest({ home });
