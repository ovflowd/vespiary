import { join } from 'node:path';
// Another program busy with databases of its own: opens and closes
// connections in a loop, so the host's POSIX locks come and go, until it is
// killed. It prints `ready` once it has started.
import { DatabaseSync } from 'node:sqlite';

const [dir = '', name = '0'] = process.argv.slice(2);
const DATABASES = 8;
let ready = false;

for (;;) {
  const dbs = Array.from({ length: DATABASES }, (_, index) => {
    const db = new DatabaseSync(join(dir, `churn-${name}-${index}.db`));

    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS t (x)');
    db.exec('INSERT INTO t VALUES (1)');

    return db;
  });

  for (const db of dbs) {
    db.close();
  }

  if (!ready) {
    ready = true;
    process.stdout.write('ready\n');
  }
}
