import type {
  JobsDeps,
  SettingsService,
  ApprovalsService,
  AuditService,
  PeopleService,
  WebChatService,
} from './types.d.ts';

export interface Reply {
  id: string;
  requestId: string;
  text: string;
  by: string;
  at: number;
  deliveredAt: number | null;
}

/** A reply with the routing fields of its request, for delivery back to a chat. */
export interface UndeliveredReply extends Reply {
  projectId: string | null;
  source: HumanRequest['source'];
  channelId: string | null;
  chatKind: string | null;
  chatId: string | null;
  personId: string | null;
  /** Its text is sealed with another master key than this node's. */
  unreadable?: boolean;
}

export interface HumanRequest {
  waitingOn: 'agent' | 'human' | 'none';
  escalationReason: string | null;
  kind?: 'question' | 'blocker' | 'info' | 'approval';
  jobId?: string | null;
  approvalRef?: string | null;
  closeReason?: string | null;
  parentRequestId: string | null;
  revision?: number;
  id: string;
  title: string;
  text: string;
  source: 'mcp' | 'chat' | 'web' | 'cli';
  channelId: string | null;
  chatKind: string | null;
  chatId: string | null;
  personId: string | null;
  fromLabel: string;
  sessionId: string | null;
  accountRef: string | null;
  status: 'open' | 'closed';
  priority: number;
  /** How many of its replies the poster has read. */
  repliesSeen: number;
  createdAt: number;
  updatedAt: number;
  /** When it was last closed, and by whom; null while open. */
  closedAt: number | null;
  closedBy: string | null;
  replies?: Reply[];
}

/** Who posted requests: any of an MCP session, an agent account or a person. */
export interface RequestPoster {
  sessionId?: string;
  accountRef?: string;
  personId?: string;
  status?: 'open' | 'closed';
  limit?: number;
}

export interface RequestDeps extends JobsDeps {
  settings: SettingsService;
  approvals: ApprovalsService;
  audit: AuditService;
  people: PeopleService;
  webChat: WebChatService;
}
