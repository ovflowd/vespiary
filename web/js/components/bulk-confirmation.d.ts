import type { Markup } from '../types.d.ts';

/** An affected record in a bulk confirmation. */
export interface BulkItem {
  title: string;
  control?: Markup;
  detail?: Markup;
}

/** The effect and targets presented for review before a bulk action. */
export interface BulkReview {
  description: string;
  items?: BulkItem[];
  count?: number;
  heading?: string;
}
