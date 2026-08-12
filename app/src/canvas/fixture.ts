import type { EdgeSpec, GraphSnapshot, NodeSnapshot, NodeStatus } from '@ork/core';

/** Snapshot fixtures for the canvas tests. Nothing imports this at runtime. */
export function node(
  id: string,
  options: {
    parent?: string;
    status?: NodeStatus;
    type?: string;
    title?: string;
    edges?: EdgeSpec[];
    blocked?: boolean;
  } = {},
): NodeSnapshot {
  return {
    fm: {
      id,
      type: options.type ?? 'feature',
      title: options.title ?? id,
      status: options.status ?? 'idea',
      ...(options.parent ? { parent: options.parent } : {}),
      ...(options.edges ? { edges: options.edges } : {}),
    },
    body: '',
    file: `nodes/${id}.md`,
    derived: {
      blocked: options.blocked ?? false,
      blockers: [],
      superseded: false,
      supersededBy: [],
    },
  };
}

export function graph(...nodes: NodeSnapshot[]): GraphSnapshot {
  return { nodes, problems: [] };
}
