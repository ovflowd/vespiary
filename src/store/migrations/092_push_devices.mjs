import { dialects } from './dialect.mjs';

export const id = '092_push_devices';
/** Its number in builds of the 0.2.0 branch. */
export const developmentId = '088_push_devices';

// Session expiry deliberately leaves the subscription in place.
export const { sqlite, postgres } = dialects(`
CREATE TABLE push_devices (
  id TEXT PRIMARY KEY,
  person_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL REFERENCES webauthn_credentials(id) ON DELETE CASCADE,
  session_hash TEXT NOT NULL,
  label TEXT NOT NULL CHECK (length(label) <= 80),
  endpoint_digest TEXT NOT NULL UNIQUE,
  sealed TEXT NOT NULL,
  sent {{JSON}} NOT NULL,
  created_at BIGINT NOT NULL,
  last_sent_at BIGINT,
  retry_at BIGINT,
  failures INTEGER NOT NULL DEFAULT 0,
  broken INTEGER NOT NULL DEFAULT 0 CHECK (broken IN (0, 1))
);
CREATE INDEX push_devices_person ON push_devices (person_id);
CREATE INDEX push_devices_session ON push_devices (session_hash);
CREATE INDEX push_devices_passkey ON push_devices (credential_id);
`);
