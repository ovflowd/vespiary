// Another program on a store's database: opens its own connection, does one
// thing, closes it and prints the outcome as JSON.
import { DatabaseSync } from 'node:sqlite';

const [path = '', action = '', sql = ''] = process.argv.slice(2);
// A write never waits for the lock: a busy database is the answer the tests
// look for. A read in WAL mode waits for nobody but a recovery.
const db = new DatabaseSync(path, { timeout: action === 'write' ? 0 : 2000 });
let outcome;

try {
  if (action === 'write') {
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
    outcome = { ok: true };
  } else {
    outcome = { ok: true, rows: db.prepare(sql).all() };
  }
} catch (error) {
  const { message, errcode } = /** @type {any} */ (error);
  outcome = { ok: false, message, errcode };
}

db.close();
process.stdout.write(JSON.stringify(outcome));
