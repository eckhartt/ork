/**
 * The laptop side of the stopped-service cutover — `@ork/core/handover`
 * (specification `01M44SZ5ZZ` §8, §10): the consistent stopped-daemon
 * device-state read and its one-time conversion, the old application's
 * flushed drafts, the fence on the former local authority and the one
 * pre-handover way back. Node-only (SQLite, files, Git); never in a browser
 * bundle.
 */
export * from './handover/legacyState.js';
export * from './handover/legacyDrafts.js';
export * from './handover/conversion.js';
export * from './handover/record.js';
export * from './handover/fence.js';
