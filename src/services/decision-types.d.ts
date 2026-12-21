import type { z } from 'zod';

import type { decisionInput } from './decision-input.mjs';

export type DecisionInput = z.output<typeof decisionInput>;
export type DecisionOption = DecisionInput['options'][number];
export type DecisionDetail = Pick<
  DecisionInput,
  'context' | 'options' | 'recommendation' | 'default' | 'work_ref'
> & {
  detected?: boolean;
  choice?: string;
  note?: string;
  landing?: { key: string; base: string };
};

export interface DecisionOrigin {
  by: string;
  principal?: string;
  key?: string;
  detected?: boolean;
  landing?: DecisionDetail['landing'];
}

import type {
  BoundOperations,
  ProjectsService,
  ServiceDeps,
  Services,
  SettingsService,
} from './types.d.ts';

export interface ApprovalsDeps extends ServiceDeps, Pick<Services, 'kv'> {
  verifyTerms: (id: string, person: string, since: number) => Promise<boolean>;
  queue: BoundOperations<{
    cancel: typeof import('./queue/control.mjs').cancel;
    resume: typeof import('./queue/control.mjs').resume;
    setModel: typeof import('./queue/model.mjs').setModel;
  }>;
  settings: SettingsService;
  projects: ProjectsService;
  pollMs: number;
}
