/** Inline Markdown: text (shown as is), a line break, code or a formatted span. */
export type MdInline =
  | string
  | { type: 'break' }
  | { type: 'code'; text: string }
  | { type: 'strong' | 'em' | 'del'; children: MdInline[] }
  | { type: 'link'; href: string; children: MdInline[] };

/** Alignment of a table column; null when the delimiter row sets none. */
export type MdAlign = 'left' | 'center' | 'right' | null;

/** A block of Markdown. */
export type MdBlock =
  | { type: 'paragraph'; children: MdInline[] }
  | { type: 'heading'; level: number; children: MdInline[] }
  | { type: 'code'; lang: string; text: string }
  | {
      type: 'list';
      ordered: boolean;
      start: number;
      loose: boolean;
      items: MdBlock[][];
    }
  | { type: 'quote'; children: MdBlock[] }
  | { type: 'rule' }
  | {
      type: 'table';
      align: MdAlign[];
      head: MdInline[][];
      rows: MdInline[][][];
    };

/** A parsed block and the index of the first line after it. */
export interface MdParsed {
  block: MdBlock;
  next: number;
}

/** State of one inline parse. */
export interface MdScan {
  text: string;
  depth: number;
  inLink: boolean;
  out: MdInline[];
  buffer: string;
  /** Delimiters (`*2`, `` `3 ``) known to have no partner from an index on. */
  unmatched: Map<string, number>;
}
