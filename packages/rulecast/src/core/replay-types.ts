export interface TranscriptEdit {
  file: string
  before: string | null
  after: string
}

export interface TranscriptTurn {
  index: number
  edits: TranscriptEdit[]
}

export interface TranscriptAgent {
  agent: string
  turns: TranscriptTurn[]
  unknown: number
}

export interface TranscriptSession {
  session: string
  modified: number
  agents: TranscriptAgent[]
}
