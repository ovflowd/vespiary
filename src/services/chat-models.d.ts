/** The dashboard chat's transcript, as `web-chat.mjs` stores it. */

/** What a chat platform calls one of a person's identities. */
export interface IdentityName {
  displayName: string | null;
  username: string | null;
  /** When it was last learned. */
  at: number;
}

/** One part of a web chat message: what the panel renders, by reference. */
export type WebChatPart =
  | {
      type: 'image' | 'file';
      uploadId: string;
      name: string;
      mime: string;
      size: number;
    }
  | { type: 'approval'; ref: string }
  | { type: 'request'; requestId: string };

export type WebChatKind = 'text' | 'progress' | 'approval' | 'notice';

export interface NotificationVisibility {
  notificationKeys?: string[];
  requiredRoles?: string[];
  /** A command reply needs the same capability when read back. */
  requiredPermission?:
    | 'job.view'
    | 'job.approve'
    | 'queue'
    | 'operate'
    | `notifications.receive:${string}`;
  ownerOnly?: boolean;
  approvalId?: string;
  projectId?: string;
  /** A combined answer needs continued access to every project it covers. */
  requiredProjects?: string[];
}
export interface WebChatMessageInput extends NotificationVisibility {
  conversationId?: string;
  sourceMessageId?: string;
  personId: string;
  direction: 'in' | 'out';
  kind: WebChatKind;
  text: string;
  parts?: WebChatPart[];
  requestId?: string | null;
}

export interface WebChatMessage {
  id: number;
  direction: 'in' | 'out';
  kind: WebChatKind;
  text: string;
  parts: WebChatPart[];
  requestId: string | null;
  /** When the orchestrator got the person's message; null for Vespiary's own. */
  receivedAt: number | null;
  createdAt: number;
}

export interface WebChatUploadInput {
  personId: string;
  kind: 'file' | 'image';
  path: string;
  /** The type its content was detected as, never what the browser said. */
  mime: string;
  size: number;
  /** The browser's file name, sanitized. */
  original: string;
}

export interface WebChatUpload extends WebChatUploadInput {
  id: string;
  messageId: number | null;
  createdAt: number;
  attachedAt: number | null;
}
