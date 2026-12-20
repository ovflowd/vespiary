import type { createReviewService } from './autopilot.mjs';
import type { createFollowupsService } from './followups.mjs';

export interface ReviewServices {
  reviews: ReturnType<typeof createReviewService>;
  followups: ReturnType<typeof createFollowupsService>;
}
