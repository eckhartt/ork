import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML } from '../src/defaults.js';
import {
  LEGACY_ARCHIVED_STATUS,
  defaultStatus,
  isClaimed,
  isInPlay,
  isTakeable,
  statusCategory,
  statusNames,
  type TakeabilityInput,
} from '../src/status.js';

const config = parseConfig(DEFAULT_CONFIG_YML);

describe('the per-type status vocabulary', () => {
  it('answers what a type accepts, in declaration order', () => {
    expect(statusNames('feature', config)).toEqual(['todo', 'active', 'done', 'dropped']);
    expect(statusNames('decision', config)).toEqual(['proposed', 'deciding', 'ruled', 'moot']);
    expect(statusNames('doc', config)).toEqual([
      'planned',
      'draft',
      'living',
      'filed',
      'retired',
    ]);
    expect(statusNames('session', config)).toEqual(['closed']);
  });

  it('is born at the first name listed', () => {
    expect(defaultStatus('feature', config)).toBe('todo');
    expect(defaultStatus('decision', config)).toBe('proposed');
    expect(defaultStatus('doc', config)).toBe('planned');
    // A record of something that already happened has no earlier state.
    expect(defaultStatus('session', config)).toBe('closed');
  });

  it('maps every name to a category, and different names to the same one', () => {
    expect(statusCategory('decision', 'ruled', config)).toBe('done');
    expect(statusCategory('feature', 'done', config)).toBe('done');
    // The point of the two layers: doc says it two ways, both mean done, so
    // "everything unfinished" reads all three types without knowing a name.
    expect(statusCategory('doc', 'living', config)).toBe('done');
    expect(statusCategory('doc', 'filed', config)).toBe('done');
    expect(statusCategory('doc', 'retired', config)).toBe('dropped');
  });

  it('returns no category for a name the type does not declare', () => {
    expect(statusCategory('doc', 'ruled', config)).toBe(undefined);
    expect(statusCategory('feature', 'nonsense', config)).toBe(undefined);
  });

  it('reads an unmigrated type through the legacy vocabulary', () => {
    // A type whose config entry declares no statuses — every type on a data
    // branch the migration has not reached yet.
    const legacy = parseConfig('edgeTypes: [relates]\ntypes:\n  memo:\n');
    expect(statusNames('memo', legacy)).toEqual(['idea', 'active', 'done', 'archived']);
    expect(defaultStatus('memo', legacy)).toBe('idea');
    expect(statusCategory('memo', 'idea', legacy)).toBe('todo');
    expect(statusCategory('memo', 'archived', legacy)).toBe('dropped');
  });
});

describe('in-play, which is what blocks', () => {
  const facts = (status: string, archived = false) => ({ type: 'feature', status, archived });

  it('holds while the blocker is todo or active', () => {
    expect(isInPlay(facts('todo'), config)).toBe(true);
    expect(isInPlay(facts('active'), config)).toBe(true);
  });

  it('drops at either terminal category, not just at done', () => {
    expect(isInPlay(facts('done'), config)).toBe(false);
    // The fault this rework exists to fix: work nobody will ever do went on
    // blocking because 'dropped' had no way to be said.
    expect(isInPlay(facts('dropped'), config)).toBe(false);
  });

  it('drops when the blocker is archived, whatever its status says', () => {
    expect(isInPlay(facts('todo', true), config)).toBe(false);
  });
});

describe('a claim', () => {
  it('is the claimed meta key, alone', () => {
    expect(isClaimed({ claimed: 'session-3' })).toBe(true);
    expect(isClaimed({ hitl: true })).toBe(false);
    expect(isClaimed(undefined)).toBe(false);
    expect(isClaimed({ claimed: '' })).toBe(false);
    expect(isClaimed({ claimed: false })).toBe(false);
  });
});

/**
 * The frontier rule, in one place because the CLI and the canvas each had their
 * own and the two disagreed. Every disqualifier gets its own test: this is the
 * function that decides what an agent is handed next.
 */
describe('the takeability predicate', () => {
  const takeable: TakeabilityInput = {
    type: 'feature',
    status: 'todo',
    archived: false,
    blocked: false,
    claimed: false,
  };

  it('takes an unblocked, unclaimed todo node of an actionable type', () => {
    expect(isTakeable(takeable, config)).toBe(true);
    for (const type of ['feature', 'bug', 'spike']) {
      expect(isTakeable({ ...takeable, type }, config), type).toBe(true);
    }
    expect(isTakeable({ ...takeable, type: 'decision', status: 'proposed' }, config)).toBe(true);
  });

  it('refuses a type that carries no actionable marker', () => {
    // Findings are not a ticket and scope is not work, however todo they look.
    expect(isTakeable({ ...takeable, type: 'research' }, config)).toBe(false);
    expect(isTakeable({ ...takeable, type: 'group' }, config)).toBe(false);
    expect(isTakeable({ ...takeable, type: 'doc', status: 'planned' }, config)).toBe(false);
    // A type config has never heard of is not takeable either.
    expect(isTakeable({ ...takeable, type: 'invented' }, config)).toBe(false);
  });

  it('refuses every category but todo', () => {
    for (const status of ['active', 'done', 'dropped']) {
      expect(isTakeable({ ...takeable, status }, config), status).toBe(false);
    }
    // Names, not categories, are what differ per type — a decision that is
    // being decided is as untakeable as a feature that is active.
    expect(isTakeable({ ...takeable, type: 'decision', status: 'deciding' }, config)).toBe(false);
  });

  it('refuses a blocked node', () => {
    expect(isTakeable({ ...takeable, blocked: true }, config)).toBe(false);
  });

  it('refuses a claimed node whatever its status', () => {
    // The canvas bug, pinned: a claim is a claim even when the claimant never
    // got around to setting an active status.
    expect(isTakeable({ ...takeable, claimed: true }, config)).toBe(false);
    expect(isTakeable({ ...takeable, status: 'todo', claimed: true }, config)).toBe(false);
  });

  it('refuses an archived node', () => {
    expect(isTakeable({ ...takeable, archived: true }, config)).toBe(false);
    // While archiving is still a status write, that is where archived is read
    // from — and the predicate never learns which, because it takes the fact.
    expect(
      isTakeable({ ...takeable, status: LEGACY_ARCHIVED_STATUS, archived: true }, config),
    ).toBe(false);
  });
});
