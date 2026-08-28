/**
 * What the strip calls each tab.
 *
 * A tab is named after the node it is focused on, because that is the one
 * thing about a tab a reader chose. The strip could have shown "Tab 1" and
 * been correct about nothing.
 *
 * The interesting half is the ambiguity, and it is the reason this is a
 * function over the whole LIST rather than a name computed per tab: whether
 * `tabs T2` needs an id after it is not a fact about that tab, it is a fact
 * about the row it is sitting in. Two views of the same feature, one drilled
 * into and one not, are common enough in this app to be the normal case.
 */

import { ROOT, shortId } from '../data/graph.js';
import type { Tab, TabId } from './tabs.js';

/** One tab, as the strip draws it. */
export interface TabLabel {
  id: TabId;
  /** The focused node's title — the whole of what the tab is called. */
  title: string;
  /**
   * The muted short id, or null when the title already says which tab this is.
   *
   * Shown only when it would actually help: another tab in the row shares this
   * title AND is focused somewhere else. Two tabs on the SAME node get no
   * hint, because the id is the same id and printing it twice tells the reader
   * nothing they did not already know — what makes those two tabs different is
   * their filter and their camera, and neither fits in a tab.
   */
  hint: string | null;
}

/**
 * The row, named.
 *
 * `titleOf` is total and supplied by the caller: it is the one part of this
 * that needs the graph, and keeping it out here is what lets the ambiguity
 * rule be tested by calling a function. The caller answers for the root (there
 * is no node to name) and for a focus the snapshot does not have (a node
 * archived out from under a tab, or a broadcast that has not landed yet).
 */
/**
 * The node a tab is *about*, for naming. Normally the focus. A tab focused at
 * the root but filtered to a neighbourhood is about its anchor: that is how
 * `ork zoom --new-tab` opens one, and a strip that called every such tab
 * "all" would hide the one thing that tells them apart.
 */
export function subjectOf(tab: Tab): string {
  const near = tab.filter.predicates.neighbourhood;
  return tab.focus === ROOT && near ? near.anchor : tab.focus;
}

export function tabLabels(
  tabs: readonly Tab[],
  titleOf: (subject: string) => string,
): TabLabel[] {
  const named = tabs.map((tab) => {
    const subject = subjectOf(tab);
    return { id: tab.id, subject, title: titleOf(subject) };
  });
  return named.map((tab) => ({
    id: tab.id,
    title: tab.title,
    hint: named.some((other) => other.title === tab.title && other.subject !== tab.subject)
      ? shortId(tab.subject)
      : null,
  }));
}
