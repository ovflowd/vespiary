/** How an SSH connection to a node is. */
export interface ForwardState {
  state: 'connecting' | 'connected' | 'down';
  /** Since when it is so, null before the first try. */
  since: number | null;
  /** Why it is down and what to do about it, in words. */
  error: string | null;
}

/** An SSH connection to a node, with the token it belongs to as its id. */
export interface ForwardView extends ForwardState {
  id: string;
  /** Null until the machine joined. */
  nodeId: string | null;
  name: string;
  /** Such as `me@203.0.113.7`. */
  target: string;
}
