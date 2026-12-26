import {
  GraphQLError,
  Kind,
  type ASTVisitor,
  type FragmentDefinitionNode,
  type SelectionSetNode,
  type ValidationContext,
  type ValueNode,
} from 'graphql';
import { ErrorCode } from '../shared/error-codes.js';
import { GRAPHQL_MAX_COST, GRAPHQL_MAX_DEPTH, MAX_PAGE_SIZE } from '../shared/security.js';

type Fragments = Map<string, FragmentDefinitionNode>;

function fragmentsOf(context: ValidationContext): Fragments {
  const map: Fragments = new Map();
  for (const d of context.getDocument().definitions) {
    if (d.kind === Kind.FRAGMENT_DEFINITION) map.set(d.name.value, d);
  }
  return map;
}

/**
 * Walks a selection set through fragments (each fragment once per path, so a cycle cannot loop:
 * graphql's own NoFragmentCycles rule reports it). `visit` returns the value for one field.
 */
function walk(
  set: SelectionSetNode,
  fragments: Fragments,
  onField: (
    name: string,
    args: readonly { name: { value: string }; value: ValueNode }[],
    child: SelectionSetNode | undefined,
  ) => number,
  combine: (a: number, b: number) => number,
  path: Set<string> = new Set(),
): number {
  let result = 0;
  for (const s of set.selections) {
    if (s.kind === Kind.FIELD) {
      result = combine(result, onField(s.name.value, s.arguments ?? [], s.selectionSet));
    } else if (s.kind === Kind.INLINE_FRAGMENT) {
      result = combine(result, walk(s.selectionSet, fragments, onField, combine, path));
    } else {
      const name = s.name.value;
      const fragment = fragments.get(name);
      if (!fragment || path.has(name)) continue;
      path.add(name);
      result = combine(result, walk(fragment.selectionSet, fragments, onField, combine, path));
      path.delete(name);
    }
  }
  return result;
}

/** Introspection fields (__schema, __type) are left to the introspection switch. */
const isMeta = (name: string) => name.startsWith('__');

export function depthOf(set: SelectionSetNode, fragments: Fragments): number {
  const depth = (s: SelectionSetNode): number =>
    walk(
      s,
      fragments,
      (name, _args, child) => (isMeta(name) ? 0 : 1 + (child ? depth(child) : 0)),
      Math.max,
    );
  return depth(set);
}

function pageSize(args: readonly { name: { value: string }; value: ValueNode }[]): number {
  const first = args.find((a) => a.name.value === 'first');
  if (!first) return 1;
  if (first.value.kind === Kind.INT)
    return Math.max(1, Math.min(Number(first.value.value), MAX_PAGE_SIZE));
  // A variable (or anything else): assume the largest page.
  return MAX_PAGE_SIZE;
}

export function costOf(set: SelectionSetNode, fragments: Fragments): number {
  const cost = (s: SelectionSetNode, times: number): number =>
    walk(
      s,
      fragments,
      (name, args, child) => {
        if (isMeta(name)) return 0;
        const inner = times * pageSize(args);
        return times + (child ? cost(child, inner) : 0);
      },
      (a, b) => a + b,
    );
  return cost(set, 1);
}

/** QUERY_TOO_DEEP when an operation nests deeper than `max` fields. */
export const depthLimitRule =
  (max = GRAPHQL_MAX_DEPTH) =>
  (context: ValidationContext): ASTVisitor => {
    const fragments = fragmentsOf(context);
    return {
      OperationDefinition(op) {
        const depth = depthOf(op.selectionSet, fragments);
        if (depth > max) {
          context.reportError(
            new GraphQLError(`The query is nested too deeply (${depth}; at most ${max})`, {
              nodes: [op],
              extensions: { code: ErrorCode.QUERY_TOO_DEEP, details: { max } },
            }),
          );
        }
      },
    };
  };

/** QUERY_TOO_COMPLEX when an operation's cost passes `max`. */
export const costLimitRule =
  (max = GRAPHQL_MAX_COST) =>
  (context: ValidationContext): ASTVisitor => {
    const fragments = fragmentsOf(context);
    return {
      OperationDefinition(op) {
        const cost = costOf(op.selectionSet, fragments);
        if (cost > max) {
          context.reportError(
            new GraphQLError(`The query asks for too much at once (${cost}; at most ${max})`, {
              nodes: [op],
              extensions: { code: ErrorCode.QUERY_TOO_COMPLEX, details: { max, cost } },
            }),
          );
        }
      },
    };
  };
