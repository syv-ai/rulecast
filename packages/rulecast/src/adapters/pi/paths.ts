import { homedir } from "node:os"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

export function piToolPath(
  value: unknown,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (typeof value !== "string") return null
  let file = value.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")
  if (file.startsWith("@")) file = file.slice(1)
  if (file === "~" || file.startsWith("~/")) file = resolve(env.HOME || homedir(), file.slice(2))
  try {
    if (file.startsWith("file://")) file = fileURLToPath(file)
    return resolve(cwd, file)
  } catch {
    return null
  }
}
