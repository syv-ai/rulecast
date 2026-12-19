import { existsSync } from "node:fs"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"

/** A fixture project's own tools directory: <root>/node_modules/.bin. */
function binDir(root: string): string {
  return path.join(root, "node_modules", ".bin")
}

/** The workspace's own copy of a tool, so a fixture can run the real thing. */
export function realTool(tool: string): string | null {
  const binary = path.resolve("node_modules", ".bin", tool)
  return existsSync(binary) ? binary : null
}

/**
 * Puts a real tool in the fixture's node_modules/.bin. It forwards rather than symlinking: pnpm's
 * .bin entries are shell shims that locate the package from their own path, so a symlink to one
 * resolves against the fixture and fails with MODULE_NOT_FOUND. `exec` keeps $0 at the real shim.
 *
 * Throws when the tool is not installed: a fixture must not quietly test nothing.
 */
export async function linkTool(root: string, tool: string): Promise<void> {
  const binary = realTool(tool)
  if (binary === null) throw new Error(`${tool} is not installed in the workspace; run pnpm install`)
  await mkdir(binDir(root), { recursive: true })
  const forwarder = path.join(binDir(root), tool)
  await writeFile(forwarder, `#!/bin/sh\nexec ${JSON.stringify(binary)} "$@"\n`)
  await chmod(forwarder, 0o755)
}
