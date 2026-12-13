import { createHash } from "node:crypto"

import type { FileReader } from "./hook-plan"
import type { AdapterInstall } from "./types"

interface Ownership {
  version: 1
  files: Record<string, string>
}

export interface ArtifactWrite {
  file: string
  content: string
  created: boolean
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

async function ownership(read: FileReader, file: string): Promise<{ text: string | null; value: Ownership }> {
  const current = await read(file)
  if (current === null) return { text: null, value: { version: 1, files: {} } }
  try {
    const value = JSON.parse(current.text) as Ownership
    if (
      value.version !== 1 ||
      typeof value.files !== "object" ||
      value.files === null ||
      Array.isArray(value.files) ||
      !Object.values(value.files).every((hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))
    ) {
      throw new Error("invalid ownership manifest")
    }
    return { text: current.text, value }
  } catch {
    throw new Error(`${file}: cannot verify ownership; back up and move this file, then run rulecast install again`)
  }
}

export async function planOwnedFiles(read: FileReader, install: AdapterInstall): Promise<ArtifactWrite[]> {
  const protectedFiles = install.files.filter((file) => file.protected)
  if (protectedFiles.length === 0) return []
  const manifest = install.ownershipFile
  if (manifest === undefined) throw new Error("protected files require an ownership manifest")
  const current = await ownership(read, manifest)
  const files = { ...current.value.files }
  const writes: ArtifactWrite[] = []
  const collisions: string[] = []
  for (const { file, content } of protectedFiles) {
    const existing = await read(file)
    if (existing !== null && files[file] !== digest(existing.text)) {
      collisions.push(file)
      continue
    }
    if (existing?.text !== content) writes.push({ file, content, created: existing === null })
    files[file] = digest(content)
  }
  if (collisions.length > 0) {
    throw new Error(
      `Cannot install: protected file collision at ${collisions.join(", ")}. These files are foreign or edited; back up and move them, then run rulecast install again. No files were changed.`,
    )
  }
  const content = `${JSON.stringify({ version: 1, files }, null, 2)}\n`
  if (current.text !== content) writes.push({ file: manifest, content, created: current.text === null })
  return writes
}

export async function removableOwnedFiles(
  read: FileReader,
  install: AdapterInstall,
): Promise<{ files: string[]; manifest: ArtifactWrite | null; removeManifest: string | null }> {
  if (install.ownershipFile === undefined) return { files: [], manifest: null, removeManifest: null }
  const file = install.ownershipFile
  const current = await ownership(read, file).catch(() => null)
  if (current === null || current.text === null) return { files: [], manifest: null, removeManifest: null }
  const hashes = { ...current.value.files }
  const files: string[] = []
  for (const artifact of install.files.filter((entry) => entry.protected)) {
    const existing = await read(artifact.file)
    if (existing !== null && hashes[artifact.file] !== digest(existing.text)) continue
    if (existing !== null) files.push(artifact.file)
    delete hashes[artifact.file]
  }
  if (Object.keys(hashes).length === 0) return { files, manifest: null, removeManifest: file }
  const content = `${JSON.stringify({ version: 1, files: hashes }, null, 2)}\n`
  return {
    files,
    manifest: current.text === content ? null : { file, content, created: false },
    removeManifest: null,
  }
}
