// Test stand-in for `vespiary exec-wrapper --socket` as vespiary-agent@.service
// runs it: the connection is fd 0.
import { serveAgentRequest } from '../../isolation.mjs';

const [home = ''] = process.argv.slice(2);
process.exitCode = await serveAgentRequest({ home });
