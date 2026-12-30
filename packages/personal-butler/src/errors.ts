/**
 * Typed errors for `@gotong/personal-butler`.
 *
 * Project rule (CLAUDE.md §4.2): throw a typed error with a code, not a bare
 * `Error`. Callers switch on `.code` rather than string-matching a message.
 */

export type ButlerErrorCode =
  /** A `GovernedActionToolset` was built with no tool specs. */
  | 'no_governed_tools'
  /** Two governed tool specs share a name — `callTool` would mis-route. */
  | 'duplicate_governed_tool'
  /** Task notebook (TN-M1): the referenced task doesn't exist or is closed. */
  | 'task_note_not_found'
  /** Task notebook (TN-M1): bad input (empty / too long / bad step index). */
  | 'task_note_invalid'
  /** Task notebook (TN-M1): an explicit cap refused the op (no silent caps). */
  | 'task_note_limit'
  /** Knowledge library (LIB-M2): bad path / bad content / wrong area. */
  | 'knowledge_invalid'
  /** Knowledge library (LIB-M2): the referenced file doesn't exist. */
  | 'knowledge_not_found'
  /** Knowledge library (LIB-M2): an explicit cap refused the op (no silent caps). */
  | 'knowledge_limit'
  /** Long-run dossier (LONG-M1): bad input (bad taskId / empty objective / bad budget). */
  | 'longrun_invalid'
  /** Long-run dossier (LONG-M1): the referenced task dossier doesn't exist. */
  | 'longrun_not_found'
  /** Long-run dossier (LONG-M1): an explicit cap refused the op (no silent caps). */
  | 'longrun_limit'
  /** Life dossiers (LIFE-M1): bad stream / field / section / evidence. */
  | 'life_invalid'
  /** Life dossiers (LIFE-M1): the referenced domain / record / item doesn't exist. */
  | 'life_not_found'
  /** Life dossiers (LIFE-M1): an explicit cap or read budget refused the op. */
  | 'life_limit'
  /** Life dossiers (LIFE-M1): dossier revision moved since it was read. */
  | 'life_conflict'
  /**
   * Life dossiers: a file exists but could not be read (permissions, I/O, a
   * directory in its place). Never reported as "empty" — only a missing file is.
   */
  | 'life_unreadable'
  /**
   * Life dossiers: a write of member data (record / dossier / registry) failed
   * (permissions, disk full, read-only FS). Nothing was committed.
   */
  | 'life_unwritable'

export class ButlerError extends Error {
  readonly code: ButlerErrorCode

  constructor(code: ButlerErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ButlerError'
    this.code = code
  }
}
