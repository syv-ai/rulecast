import path from "node:path"
import { INSTALLED_SH } from "../../core/binary-home"

export const HOOK_SCRIPT_FILE = ".codex/hooks/rulecast.sh"

export const HOOK_COMMAND = `sh -c 'find_hook() { dir=$1; while :; do if [ -f "$dir/${HOOK_SCRIPT_FILE}" ]; then exec sh "$dir/${HOOK_SCRIPT_FILE}"; fi; [ "$dir" = / ] && break; dir=$(dirname "$dir"); done; }; find_hook "$PWD"; common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || exit 0; prefix=$(git rev-parse --show-prefix 2>/dev/null); main=$(CDPATH= cd -- "$common/.." && pwd -P) || exit 0; [ ! -d "$main/$prefix" ] || find_hook "$main/$prefix"; exit 0'`

export const HOOK_SCRIPT = `#!/bin/sh
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P) || exit 0
payload=$(cat)
run_rulecast() {
  printf '%s' "$payload" | "$1" hook codex
  status=$?
  if [ "$status" -ne 126 ] && [ "$status" -ne 127 ]; then
    exit "$status"
  fi
}
project_rulecast="$root/node_modules/.bin/rulecast"
if [ -x "$project_rulecast" ]; then
  run_rulecast "$project_rulecast"
fi
common=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
if [ -n "$common" ]; then
  prefix=$(git -C "$root" rev-parse --show-prefix 2>/dev/null)
  for main_rulecast in "$common/../$prefix/node_modules/.bin/rulecast" "$common/../node_modules/.bin/rulecast"; do
    if [ -x "$main_rulecast" ]; then
      run_rulecast "$main_rulecast"
    fi
  done
fi
if command -v rulecast >/dev/null 2>&1; then
  run_rulecast rulecast
fi
installed_rulecast=${INSTALLED_SH}
if [ -x "$installed_rulecast" ]; then
  run_rulecast "$installed_rulecast"
fi
if printf '%s' "$payload" | grep -qE '"hook_event_name"[[:space:]]*:[[:space:]]*"SessionStart"'; then
  printf '%s' '{"systemMessage":"rulecast is configured but not installed; no rules ran. Install rulecast, then run rulecast doctor. Review new or changed hooks with /hooks in Codex."}'
fi
exit 0
`

export const PERSONAL_HOOK_SCRIPT = HOOK_SCRIPT.replace(
  'root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P) || exit 0',
  "root=$PWD",
).replace(
  `project_rulecast="$root/node_modules/.bin/rulecast"
if [ -x "$project_rulecast" ]; then
  run_rulecast "$project_rulecast"
fi`,
  `dir=$root
while :; do
  project_rulecast="$dir/node_modules/.bin/rulecast"
  if [ -x "$project_rulecast" ]; then
    run_rulecast "$project_rulecast"
  fi
  [ "$dir" = / ] && break
  dir=$(dirname "$dir")
done`,
)

export function personalCommand(dir: string): string {
  return `sh '${path.join(dir, "hooks/rulecast.sh").replaceAll("'", "'\"'\"'")}'`
}

export function personalCommandDir(command: string): string | null {
  if (!command.startsWith("sh '") || !command.endsWith("'")) return null
  const file = command.slice(4, -1).replaceAll("'\"'\"'", "'")
  if (!path.isAbsolute(file) || !file.endsWith("/hooks/rulecast.sh")) return null
  const dir = path.dirname(path.dirname(file))
  return personalCommand(dir) === command ? dir : null
}
