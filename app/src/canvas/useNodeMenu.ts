import { useCallback, useMemo, type Dispatch, type SetStateAction } from 'react';
import { defaultStatus, type ClientOp, type NodeSnapshot, type OrkConfig } from '@ork/core/types';
import { copyText } from '../data/clipboard.js';
import {
  collapseNext,
  nodeMenuItems,
  type NodeMenuCommandAction,
  type NodeMenuItem,
} from './nodeMenu.js';
import type { CameraChannel } from './camera.js';
import { createMutation, creatableTypes, reparentMutation } from './writer.js';
import type { GraphTree } from './tree.js';

/**
 * Doing what the node menu says.
 *
 * The builder decides what the menu offers; this decides what happens when
 * something is picked, and it lives at the page for the same reason the camera
 * channel does: the four things these actions need — the collapse set, the
 * camera, the navigation and the rpc — are owned there, and half of them are
 * not reachable from the node panel at all. So the page assembles this once
 * and hands the same object to both mounts. Neither mount performs an action
 * of its own.
 *
 * Two things are deliberately NOT in here, because they are chrome rather than
 * action: the create form (`create-inside` needs a type and a title before
 * there is anything to send — `create` below takes it from there) and the
 * archive confirmation. Each mount asks those questions in its own surface and
 * then calls in.
 *
 * Errors come back as a string rather than thrown. Both mounts already have a
 * place to show the reason a write was refused — the canvas its popover
 * footer, the panel its banner — and a rejected promise crossing that boundary
 * would only be caught and turned back into this.
 */
export interface NodeMenuHostInput {
  /** The whole graph, never the filtered projection — see `NodeMenuInput`. */
  tree: GraphTree;
  collapsed: ReadonlySet<string>;
  setCollapsed: Dispatch<SetStateAction<ReadonlySet<string>>>;
  config: OrkConfig | null;
  camera: CameraChannel;
  /** Make this node the whole canvas. One navigation: focus and mode together. */
  onFocus: (id: string) => void;
  /**
   * Open a new tab on this node and show it — the tab store's spawn, reached
   * through the page for the same reason everything else here is: the store
   * lives above the outlet and neither mount can see it.
   */
  onOpenInNewTab: (id: string) => void;
  /**
   * Anchor this tab's neighbourhood here, at the default depth — the tab
   * store's `setNeighbourhood`, reached through the page for the same reason
   * `onOpenInNewTab` is: the store lives above the outlet.
   *
   * The page arms the filter edit beside it, which is what re-frames the
   * canvas. Nothing here raises a camera event of its own — see `run`.
   */
  onShowNeighbourhood: (id: string) => void;
  /** A node was just created: select it, without moving the focus. */
  onCreated: (id: string) => void;
  rpc: <T>(op: ClientOp, args?: unknown[]) => Promise<T>;
}

export interface NodeMenuHost {
  /** The menu for a node. The ONE call — both mounts render what it returns. */
  itemsFor: (id: string) => NodeMenuItem[];
  /** Perform a picked action. Resolves to the refusal to show, or null. */
  run: (id: string, action: NodeMenuCommandAction) => Promise<string | null>;
  /** The second half of `create-inside`, once a form has a type and a title. */
  create: (parent: string | null, draft: { type: string; title: string }) => Promise<string | null>;
  /** What a create form offers: the types config lets a person author. */
  createTypes: readonly string[];
  /** Where a node of that type is born — its type's first declared status. */
  bornAt: (type: string) => string;
}

export function useNodeMenu({
  tree,
  collapsed,
  setCollapsed,
  config,
  camera,
  onFocus,
  onOpenInNewTab,
  onShowNeighbourhood,
  onCreated,
  rpc,
}: NodeMenuHostInput): NodeMenuHost {
  const { raise } = camera;

  /** One op, one refusal. Nothing is applied locally — the broadcast is truth. */
  const send = useCallback(
    async (op: ClientOp, args: unknown[]): Promise<string | null> => {
      try {
        await rpc(op, args);
        return null;
      } catch (err) {
        return (err as Error).message;
      }
    },
    [rpc],
  );

  const itemsFor = useCallback(
    (id: string) => nodeMenuItems({ id, tree, collapsed, config }),
    [tree, collapsed, config],
  );

  const run = useCallback(
    async (id: string, action: NodeMenuCommandAction): Promise<string | null> => {
      switch (action.kind) {
        case 'focus':
          onFocus(id);
          return null;
        // An intent like any other: the lock suppresses it, and a node that is
        // not on this canvas (filtered out, inside a collapsed group) leaves an
        // intent the camera drops once the drawing is current. Raised anyway —
        // the menu does not get to second-guess the camera's own table.
        case 'zoom':
          raise({ kind: 'menu-zoom', id });
          return null;
        // No camera event here, unlike its neighbour. The tab is born wanting
        // a frame and the store banks that itself, because the canvas's own
        // focus raiser stays quiet across a change of tab — see `openTab`.
        // Raising on THIS tab's channel would frame the tab being left.
        case 'open-in-new-tab':
          onOpenInNewTab(id);
          return null;
        // No camera event here either, and for a different reason than its
        // neighbour's: setting an anchor IS a filter gesture, and the canvas
        // already re-frames what a filter edit left behind (`01m023hm25`).
        // The page arms that edit beside the anchor; a `menu-zoom` on top of
        // it would be a second camera answer to one gesture, and the two
        // would name different subjects — the node, and what is left of the
        // graph around it.
        case 'show-neighbourhood':
          onShowNeighbourhood(id);
          return null;
        case 'collapse':
          setCollapsed((previous) => collapseNext(previous, tree, id, action));
          return null;
        case 'copy-ref':
          return (await copyText(action.text))
            ? null
            : 'the clipboard refused this copy';
        case 'set-status':
          return send('setStatus', [id, action.status]);
        case 'archive':
          return send('archive', [id]);
        case 'restore':
          return send('restore', [id]);
        // Through the same guard every reparent goes through, so "already at
        // the top level" writes nothing rather than making a round trip to
        // find out.
        case 'move-out': {
          const mutation = reparentMutation(id, null, tree);
          return mutation ? send(mutation.op, mutation.args) : null;
        }
      }
    },
    [onFocus, onOpenInNewTab, onShowNeighbourhood, raise, setCollapsed, tree, send],
  );

  const create = useCallback(
    async (parent: string | null, draft: { type: string; title: string }): Promise<string | null> => {
      const mutation = createMutation({ ...draft, parent });
      if (!mutation) return null;
      try {
        const made = await rpc<NodeSnapshot>(mutation.op, mutation.args);
        // Type and title is all a create form asks for; the panel is where the
        // rest of a new node gets written, so selecting it is the last step.
        if (made) onCreated(made.fm.id);
        return null;
      } catch (err) {
        return (err as Error).message;
      }
    },
    [rpc, onCreated],
  );

  const createTypes = useMemo(() => (config ? creatableTypes(config) : []), [config]);
  const bornAt = useCallback((type: string) => defaultStatus(type, config ?? undefined), [config]);

  return useMemo(
    () => ({ itemsFor, run, create, createTypes, bornAt }),
    [itemsFor, run, create, createTypes, bornAt],
  );
}
