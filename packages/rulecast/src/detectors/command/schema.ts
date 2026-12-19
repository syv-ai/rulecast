import path from "node:path"

import { z } from "zod"

import { outputSchema } from "../../core/detection/outputs"
import { CORE_VARIABLES } from "../../core/template"

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Which of the tool's streams holds its findings. */
export const streamSchema = z.enum(["stdout", "stderr", "both"])

/** Exit codes that mean the tool failed, not "no findings": ty's 2 (bad config) and 101 (internal error). */
export const exitCodesSchema = z.object({ error: z.array(z.number().int()).min(1) }).strict()

/** Only findings with these rule ids; several rules can share one run and split its findings. */
export const ruleIdsSchema = z.array(z.string().min(1)).min(1)

/** Fields a rule's message can use beyond the core ones, which the tool must emit on every finding. */
export const capturesSchema = z
  .array(z.string().regex(VARIABLE_NAME, "a capture must be a template variable name"))
  .default([])
  .superRefine((captures, ctx) => {
    for (const name of captures) {
      if ((CORE_VARIABLES as readonly string[]).includes(name)) {
        ctx.addIssue({ code: "custom", message: `"${name}" is a core template variable` })
      }
    }
  })

/** Relative to the project root and inside it: a rule must not reach out of the project it belongs to. */
const insideProject = (dir: string) => {
  const normal = path.posix.normalize(dir.replaceAll("\\", "/"))
  return !path.posix.isAbsolute(normal) && !path.win32.isAbsolute(dir) && normal !== ".." && !normal.startsWith("../")
}

/**
 * `exit`: the exit status is the answer, as in a shell test. A non-zero exit is one whole-file
 * finding in each file the tool was given; nothing is read from its output. Local to `command`:
 * the shared output reader only turns text into findings.
 */
export const EXIT_OUTPUT = "exit"

export const commandSchema = z
  .object({
    /** argv. The element exactly "{{files}}" is replaced by the rule's files; otherwise they are appended. */
    run: z.array(z.string().min(1)).min(1),
    output: z.union([outputSchema, z.literal(EXIT_OUTPUT)]).default("json"),
    stream: streamSchema.optional(),
    rules: ruleIdsSchema.optional(),
    exit_codes: exitCodesSchema.optional(),
    /**
     * `files` (the default): the tool is given the rule's files. `project`: it runs on the whole
     * project with no files, and only findings in the rule's files are kept — a type checker or a
     * dead-code tool, whose answer about one file depends on the rest.
     */
    scope: z.enum(["files", "project"]).optional(),
    /**
     * Where the command runs, relative to the project root: a backend's own test runner from the
     * backend. `{{files}}` and the paths in the output are relative to it.
     */
    cwd: z
      .string()
      .min(1)
      .refine(insideProject, "cwd must be a directory inside the project, relative to its root")
      .optional(),
    captures: capturesSchema,
    /**
     * The source a finding points at is itself sensitive (a secrets scanner's finding): `{{text}}`
     * is "[redacted]" and the finding's id hashes no source line.
     */
    redact: z.boolean().optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config.output !== EXIT_OUTPUT) return
    // An exit status has no stream to read, no rule ids to filter on and no fields to capture.
    for (const key of ["stream", "rules"] as const) {
      if (config[key] !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `${key} reads the tool's output; output: exit reads none`,
        })
      }
    }
    if (config.captures.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["captures"],
        message: "captures read the tool's output; output: exit reads none",
      })
    }
  })

export type CommandConfig = z.infer<typeof commandSchema>
