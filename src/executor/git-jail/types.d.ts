import type { Stats } from 'node:fs';
export interface Copied {
  /** The copy, if there was a certificate */
  place?: string;
  /** What was left out though it can have one */
  refused: string[];
  /** What has none, which programs pass over, too */
  without: string[];
}
export interface Found {
  /** What the jail has for a name, if anything */
  place?: string;
  /** Whether every jail shows it anyway */
  shown?: boolean;
  /** Why something is missing there */
  why?: string;
  /** Whether that only matters if nothing else is there */
  minor?: boolean;
}
export type FollowOptions = {
  home: string;
  kind?: 'file' | 'folder';
  closes?: boolean;
};
export type CheckedEntry = { file: string; info: Stats };
export type CopyPlaces = { home: string; copies: string };
export type NetworkOptions = { env: Record<string, string>; copies: string };
