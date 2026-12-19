import type { DetectorRegistry } from "../detection/registry"
import type { CompiledRule } from "./rule"

/**
 * The enforcer ladder, most certain and cheapest to hold first: the one owner of the order. A
 * correction is enforced at the highest layer that holds it, as a postmortem fixes the cause at the
 * highest level it can (poka-yoke: preventing beats detecting).
 *
 * - `structure`: an API or type makes the mistake impossible.
 * - `external`: a check another tool runs catches it.
 * - `detector`: a rulecast detector catches it in the agent's turn.
 * - `judgment`: a model judges it (a metered detector).
 * - `guidance`: the convention's section is delivered; nothing checks it.
 */
export const LAYERS = ["structure", "external", "detector", "judgment", "guidance"] as const
export type Layer = (typeof LAYERS)[number]

/** The layer that enforces a rule's convention. */
export function layerOf(rule: CompiledRule, registry: DetectorRegistry): Layer {
  if (rule.enforcedBy !== null) return rule.enforcedBy.kind
  if (rule.detector === null) return "guidance"
  return registry.get(rule.detector.kind)?.metered === true ? "judgment" : "detector"
}
