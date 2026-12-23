/** Prints what systeminformation finds out about the GPUs, for `host.mjs`. */
import { graphics } from 'systeminformation';

const found = await graphics();

process.stdout.write(JSON.stringify(found));
