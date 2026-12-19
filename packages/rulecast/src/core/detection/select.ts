import { type CompiledRule, type DetectorRule, isDetectorRule } from "../compile/rule"
import type { DetectorEvent } from "../types"

export interface Selection {
  rule: DetectorRule
  files: string[]
}

/**
 * Whether a rule delivers what it finds: the one owner of that question, and the only place a
 * compiled rule's severity is compared with `candidate` (compile only checks what a candidate may
 * declare). A candidate is a dark launch: it keeps its stages and
 * detector so promoting it is one word, but no hook, `run`, `fix`, commit-msg or baseline path
 * selects it; only a backtest (`rulecast test --history`, `rulecast replay`) runs it.
 */
export function delivers(rule: Pick<CompiledRule, "severity">): boolean {
  return rule.severity !== "candidate"
}

/**
 * Whether a configured rule delivers now: switched on and not a candidate. The one owner of that
 * pair; `delivers` asks it of the severity alone.
 */
export function isDelivering(rule: Pick<CompiledRule, "enabled" | "severity">): boolean {
  return rule.enabled && delivers(rule)
}

/** `backtest`: a candidate is selected too, as the rule it would be once promoted. */
export interface SelectOptions {
  backtest?: boolean
}

const selectable = (rule: CompiledRule, options: SelectOptions) =>
  options.backtest === true ? rule.enabled : isDelivering(rule)

/** Rules whose detector runs on this event (their stages include it), with the files each applies to. */
export function selectDetectorRules(
  rules: readonly CompiledRule[],
  event: DetectorEvent,
  files: readonly string[],
  disabled: ReadonlySet<string>,
  options: SelectOptions = {},
): Selection[] {
  return rules
    .filter(
      (rule): rule is DetectorRule =>
        isDetectorRule(rule) && selectable(rule, options) && rule.stages.includes(event) && !disabled.has(rule.id),
    )
    .map((rule) => ({ rule, files: files.filter((file) => rule.matches(file)) }))
    .filter((selection) => selection.files.length > 0)
}

/** Every rule of one detector kind, in the shape the warm and check contracts take them. */
export function rulesOfKind(rules: readonly CompiledRule[], kind: string): { id: string; config: unknown }[] {
  return rules
    .filter(isDetectorRule)
    .filter((rule) => rule.detector.kind === kind)
    .map((rule) => ({ id: rule.id, config: rule.detector.config }))
}

/** Rules with stage touch that apply to one of the files and have not fired in this agent context. */
export function selectTouchRules(
  rules: readonly CompiledRule[],
  files: readonly string[],
  touched: ReadonlySet<string>,
  disabled: ReadonlySet<string>,
  options: SelectOptions = {},
): CompiledRule[] {
  return rules.filter(
    (rule) =>
      selectable(rule, options) &&
      rule.stages.includes("touch") &&
      !touched.has(rule.id) &&
      !disabled.has(rule.id) &&
      files.some((file) => rule.matches(file)),
  )
}
