import type { z } from 'zod';

import type { createForwardsService, forwardTarget } from './forwards.mjs';
import type { createJoinCodesService } from './join-codes.mjs';

/** What lets new machines in. */
export interface MachineServices {
  joinCodes: ReturnType<typeof createJoinCodesService>;
  forwards: ReturnType<typeof createForwardsService>;
}

/** A machine that cannot open this primary, as this primary reaches it. */
export type ForwardTarget = z.output<typeof forwardTarget>;

/** What a new SSH connection to a node is made of. */
export interface NewForward {
  target: ForwardTarget;
  /** Made for this connection only. */
  publicKey: string;
  privateKey: string;
}

/** As it is in the store, its private key sealed. */
export interface StoredForward extends NewForward {
  /** Stays when a machine joins and the connection gets another token. */
  id: string;
  /** When somebody last asked for a new try. */
  changedAt?: number;
}

/** An SSH connection to a node, as others may see it. */
export type Forward = Omit<StoredForward, 'privateKey'> & {
  tokenId: string;
  /** The token's label. */
  name: string;
  /** Null until the machine joined. */
  nodeId: string | null;
};
