/**
 * The vocabulary the review log (log.ts) and the proposals (proposals.ts) share: a proposal's kind and
 * the metric an adopted one is expected to move. Its own module so the log can record what proposals
 * produce without the two importing each other.
 */

/** What a proposal asks for, in the order a review shows them. */
export const PROPOSAL_KINDS = ["repair", "demote", "promote", "graduate"] as const
export type ProposalKind = (typeof PROPOSAL_KINDS)[number]

/**
 * What an adopted proposal should move: findings nobody acted on per finding fired, findings fired,
 * stops blocked or corrections made per agent turn.
 */
export const METRICS = ["effectiveFalsePositiveRate", "firedPerTurn", "blockedPerTurn", "correctionsPerTurn"] as const
export type Metric = (typeof METRICS)[number]
