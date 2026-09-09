import { ORK_LOCAL_STATE_UNAVAILABLE, ORK_SQLITE_SCHEMA_UNSUPPORTED, OrkError } from '@ork/core';
import type { RecordKind, RecordPhase } from './record.js';

/**
 * The three ways local state can say no, in one place because two modules now
 * raise them: classification and fresh initialization in `open.ts`, and the
 * schema-only upgrade in `upgrade.ts`.
 */

/** Local state cannot be used, and nothing was changed to find that out. */
export class LocalStateUnavailableError extends OrkError {
  constructor(message: string) {
    super(message, ORK_LOCAL_STATE_UNAVAILABLE);
    this.name = 'LocalStateUnavailableError';
  }
}

/** The ledger names a step this build's ladder lacks. */
export class SchemaUnsupportedError extends OrkError {
  constructor(message: string) {
    super(message, ORK_SQLITE_SCHEMA_UNSUPPORTED);
    this.name = 'SchemaUnsupportedError';
  }
}

/**
 * What a home stuck in maintenance is stuck on: the migration that stopped,
 * where it stopped, and why.
 *
 * This is what control health reports, and it is the whole difference between
 * "the service is in maintenance" and an operator being able to do anything
 * about it.
 */
export interface LocalStateHold {
  kind: RecordKind;
  migration: string;
  phase: RecordPhase;
  error: string;
}

/**
 * A local-state migration failed rather than being interrupted, and this home
 * stays in maintenance until somebody recovers it explicitly.
 *
 * The distinction this error carries is decision 2's, exactly:
 *
 * > maintenance fails or is interrupted → maintenance, across restarts, until
 * > explicit recovery; the one exception is an *interrupted* schema-only
 * > upgrade or fresh initialization of local state, which resumes
 * > automatically on the next start under the record decision 6 defines, while
 * > a *failed* step of either still stays here
 *
 * A crash cannot write anything on its way out, so an interrupted record has
 * no `error` and resumes. A failure writes its reason into the record before
 * it raises this, so the next start reads a record that says why it stopped
 * and holds rather than trying again — which is what "until explicit recovery"
 * means when nothing is there to ask.
 *
 * It is not a startup failure: the service stays up, in `maintenance`, so the
 * controls answer and health can name the phase and the error. Ordinary
 * requests are refused with `ORK_SERVICE_MAINTENANCE` throughout.
 */
export class LocalStateHeldError extends OrkError {
  constructor(
    readonly hold: LocalStateHold,
    detail?: string,
  ) {
    super(
      `this home stays in maintenance: its ${hold.kind} local-state migration ${hold.migration} ` +
        `stopped in ${hold.phase} — ${hold.error}. Every file is preserved; recover this home ` +
        'explicitly before starting the service again' +
        (detail === undefined ? '' : ` (${detail})`),
      ORK_LOCAL_STATE_UNAVAILABLE,
    );
    this.name = 'LocalStateHeldError';
  }
}
