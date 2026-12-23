import { AppError } from '../graphql/errors.js';
import { ErrorCode } from '../shared/error-codes.js';

/** Which statuses each status may move to (rule 9: anything not listed is refused). */
export type TransitionTable<S extends string> = Record<S, readonly S[]>;

export const canTransition = <S extends string>(
  table: TransitionTable<S>,
  from: S,
  to: S,
): boolean => table[from].includes(to);

/** The statuses that may move to `to`: the filter for one atomic conditional status update. */
export const statusesLeadingTo = <S extends string>(table: TransitionTable<S>, to: S): S[] =>
  (Object.keys(table) as S[]).filter((s) => table[s].includes(to));

export const transitionError = (what: string, from: string, to: string): AppError =>
  new AppError(ErrorCode.INVALID_STATUS_TRANSITION, `A ${from} ${what} cannot become ${to}`, {
    from,
    to,
  });

/** Throws INVALID_STATUS_TRANSITION unless the table allows from -> to. */
export function assertTransition<S extends string>(
  table: TransitionTable<S>,
  what: string,
  from: S,
  to: S,
): void {
  if (!canTransition(table, from, to)) throw transitionError(what, from, to);
}
