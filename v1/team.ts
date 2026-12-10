// ---------- team split ----------
// Pure: no I/O, so tests can import it without running main.ts.

import type { ReviewerStats } from "./aggregate.ts";

/** Reviews (one per reviewer per PR) given by team members vs everyone else. */
export type ReviewLoad = { inTeam: number; external: number };

/**
 * Mark each reviewer as a team member or external, and total how many reviews
 * each side gave. A review is one reviewer on one PR, so `prsReviewed.size`.
 * Logins are matched case-insensitively, as GitHub does.
 */
export function splitReviewers(
  reviewers: Record<string, Pick<ReviewerStats, "prsReviewed">>,
  teamMembers: string[],
): { inTeam: Record<string, boolean>; load: ReviewLoad } {
  const team = new Set(teamMembers.map((m) => m.toLowerCase()));
  const inTeam: Record<string, boolean> = {};
  const load: ReviewLoad = { inTeam: 0, external: 0 };
  for (const [login, s] of Object.entries(reviewers)) {
    const member = team.has(login.toLowerCase());
    inTeam[login] = member;
    load[member ? "inTeam" : "external"] += s.prsReviewed.size;
  }
  return { inTeam, load };
}
