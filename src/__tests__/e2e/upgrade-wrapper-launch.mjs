import { recordChildLaunches } from './upgrade-processes.mjs';

// Node's --import runs this before the fixture wrapper imports spawn.
const home = process.argv[6];
if (home) {
  recordChildLaunches(home);
}
