import { dialects } from './dialect.mjs';

export const id = '031_installation_history';

// Capture the redacted row in the writer's transaction, including writes by
// older cluster members during a rolling upgrade. Audit pruning stays unchanged.
const actions = `(
  'account.create', 'account.update', 'account.delete',
  'runner.pool.add', 'runner.pool.set', 'runner.pool.rm',
  'source.remote.create', 'source.remote.update', 'source.remote.delete',
  'git.account.create', 'git.account.update', 'git.account.delete', 'git.account.signin',
  'messaging.channel.create', 'messaging.channel.update', 'messaging.channel.delete',
  'updates.applied', 'login-tool.install', 'models.pull', 'models.finished', 'models.remove',
  'mcp-server.save', 'mcp-server.install', 'mcp-server.remove', 'mcp-server.scope', 'mcp-server.failure'
)`;
// 030_installation_history already captured events except Git sign-ins.
// Keep its rows even when the original audit entries have been pruned.
const table = dialects(`
CREATE TABLE IF NOT EXISTS installation_history (
  id TEXT PRIMARY KEY,
  at BIGINT NOT NULL,
  actor TEXT NOT NULL,
  via TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  data {{JSON}} NOT NULL
);
`);
const append = `INSERT INTO installation_history (id, at, actor, via, action, target, data)
  VALUES (NEW.id, NEW.at, NEW.actor, NEW.via, NEW.action, NEW.target, NEW.data);`;
const backfill = `INSERT INTO installation_history (id, at, actor, via, action, target, data)
  SELECT id, at, actor, via, action, target, data FROM audit WHERE action IN ${actions}
  ON CONFLICT (id) DO NOTHING;`;

export const sqlite = `${table.sqlite}
DROP TRIGGER IF EXISTS record_installation;
CREATE TRIGGER record_installation AFTER INSERT ON audit
WHEN NEW.action IN ${actions}
BEGIN
  ${append}
END;
${backfill}`;

export const postgres = `${table.postgres}
DROP TRIGGER IF EXISTS record_installation ON audit;
CREATE OR REPLACE FUNCTION record_installation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  ${append}
  RETURN NEW;
END;
$$;
CREATE TRIGGER record_installation AFTER INSERT ON audit
FOR EACH ROW WHEN (NEW.action IN ${actions}) EXECUTE FUNCTION record_installation();
${backfill}`;
