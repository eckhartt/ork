import { STRUCTURAL_OPERATIONS, type StructuralEdit, type StructuralOperation } from '@ork/core';

/**
 * The structural writes GraphService serves — title, status, parent, type,
 * edges, metadata and binding patches, archive and restore (ticket
 * `01M44WR5F2`, specification `01M44SZ5ZZ` §4–§6) — and the one translation
 * they need: contract arguments to the store's `StructuralEdit`.
 *
 * Nothing else is structural-specific in the API. Each edit is an ordinary
 * durable write through `GraphAuthority`: the same reservation, the same lane
 * check (now including the edit's own version comparison), the same
 * committing transition, exactly one store mutation through
 * `serverEditNode`, and the same receipt, marker, audit, finalization and
 * restart reconciliation as `create` and `setBody`.
 */

export const STRUCTURAL_WRITES: readonly StructuralOperation[] = STRUCTURAL_OPERATIONS;

/** The contract-validated arguments of a structural write, as the store's edit. Field names are the contract's own. */
export function structuralEdit(operation: StructuralOperation, args: Record<string, unknown>): StructuralEdit {
  const { expectGeneration: _generation, operationId: _operationId, ...fields } = args;
  return { operation, ...fields } as StructuralEdit;
}
