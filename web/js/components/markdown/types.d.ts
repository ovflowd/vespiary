export type ReferenceKind = 'issue' | 'mention' | 'commit' | 'url';
export type Reference = { kind: ReferenceKind; value: string };
export type ResolvedReference = { label?: string; href: string };
export type MarkdownProps = {
  source?: string | null;
  mode?: 'block' | 'inline';
  variant?: 'full' | 'compact';
  class?: string;
  openRouteLinksInNewTab?: boolean;
  onLinkClick?: (href: string, event: MouseEvent) => void;
  resolveReference?: (
    reference: Reference
  ) => ResolvedReference | null | undefined;
  maxLength?: number;
  /** Render the bounded document in one scrollable view. */
  allBlocks?: boolean;
  lazy?: boolean;
  softBreaks?: boolean;
  stickyHeader?: boolean;
  wrapCode?: boolean;
  onTaskToggle?: (update: (source: string) => string) => void;
  anchorPrefix?: string;
  /** Enable when the route can mount this document from its URL. */
  copyHeadingLinks?: boolean;
};
export type Node = {
  kind: string;
  children: Node[];
  text?: string;
  href?: string;
  info?: string;
  align?: string;
  line?: number;
  checked?: boolean;
  incomplete?: boolean;
  start?: number;
  id?: string;
};
export type Token = {
  type: string;
  children: Token[] | null;
  attrs: [string, string][] | null;
  content: string;
  info: string;
  markup: string;
  nesting: number;
  hidden: boolean;
  tag: string;
  map: [number, number] | null;
  meta: { id: number; subId?: number } | null;
};
