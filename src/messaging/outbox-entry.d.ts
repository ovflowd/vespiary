import type { OutboundMessage } from './types.d.ts';

export interface OutboxEntry {
  held?: boolean;
  deferred?: boolean;
  schedule?: Pick<
    OutboundMessage,
    'category' | 'presets' | 'reminder' | 'requestId'
  >;
  groupText?: string;
  warningKey?: string;
  digestFor?: string[];
  quietDefault?: OutboundMessage['quietDefault'];
  message: OutboundMessage;
  createdAt: number;
  /** Targets already delivered (`group:<channel>`, `dm:<person>`). */
  done: string[];
  retryAt: number;
  attempts: number;
}
