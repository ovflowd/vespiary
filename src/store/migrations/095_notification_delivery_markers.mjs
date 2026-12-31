import { dialects } from './dialect.mjs';

export const id = '095_notification_delivery_markers';

export const { sqlite, postgres } = dialects(`
CREATE TABLE notification_delivery_markers (
  scope TEXT NOT NULL,
  occurrence TEXT NOT NULL,
  device_id TEXT REFERENCES push_devices(id) ON DELETE CASCADE,
  PRIMARY KEY (scope, occurrence)
);
CREATE INDEX notification_delivery_markers_device ON notification_delivery_markers (device_id);
`);
