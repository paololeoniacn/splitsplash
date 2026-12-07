import { mergeSplitEntries, splitExpense, type SplitEntry, type SplitMode } from '../shared/split';
import { newId } from './crypto';

type ExpenseRow = {
  id: string;
  kind: 'expense' | 'transfer';
  amount: number;
  paid_by: string;
  updated_at: number;
  split_mode: string;
  deleted_at: number | null;
  member_id: string;
  value: number;
};

type AffectedExpense = {
  id: string;
  kind: 'expense' | 'transfer';
  amount: number;
  paidBy: string;
  updatedAt: number;
  splitMode: SplitMode;
  deletedAt: number | null;
  splits: SplitEntry[];
};

export class MergeBatchError extends Error {
  constructor(readonly databaseError: unknown) {
    super('member_merge_batch_failed');
  }
}

function isSplitMode(value: string): value is SplitMode {
  return value === 'equal' || value === 'exact' || value === 'shares' || value === 'percent';
}

export async function mergeMembers(
  db: D1Database,
  input: {
    roomId: string;
    actorMemberId: string;
    sourceMemberId: string;
    targetMemberId: string;
    sourceName: string;
    targetName: string;
  },
) {
  const { results } = await db
    .prepare(
      `SELECT e.id, e.kind, e.amount, e.paid_by, e.updated_at, e.split_mode, e.deleted_at, s.member_id, s.value
       FROM expenses e
       JOIN expense_splits s ON s.expense_id = e.id
       WHERE e.room_id = ?
         AND (e.paid_by = ? OR EXISTS (
           SELECT 1 FROM expense_splits source_split
           WHERE source_split.expense_id = e.id AND source_split.member_id = ?
         ))
       ORDER BY e.id, s.rowid`,
    )
    .bind(input.roomId, input.sourceMemberId, input.sourceMemberId)
    .all<ExpenseRow>();

  const expenses = new Map<string, AffectedExpense>();
  for (const row of results) {
    if (!isSplitMode(row.split_mode)) throw new Error('invalid_stored_split_mode');
    let expense = expenses.get(row.id);
    if (!expense) {
      expense = {
        id: row.id,
        kind: row.kind,
        amount: row.amount,
        paidBy: row.paid_by,
        updatedAt: row.updated_at,
        splitMode: row.split_mode,
        deletedAt: row.deleted_at,
        splits: [],
      };
      expenses.set(row.id, expense);
    }
    expense.splits.push({ memberId: row.member_id, value: row.value });
  }

  const statements: D1PreparedStatement[] = [];
  const archivedTransferIds: string[] = [];
  const now = Date.now();

  for (const expense of expenses.values()) {
    const hasSourceSplit = expense.splits.some((split) => split.memberId === input.sourceMemberId);
    const mergedSplits = mergeSplitEntries(
      expense.splitMode,
      expense.splits,
      input.sourceMemberId,
      input.targetMemberId,
    );
    const allocations = hasSourceSplit ? splitExpense(expense.amount, expense.splitMode, mergedSplits) : null;
    if (hasSourceSplit) statements.push(db.prepare('DELETE FROM expense_splits WHERE expense_id = ?').bind(expense.id));

    // Setting zero deliberately trips the database constraint when the read snapshot is stale.
    statements.push(
      db
        .prepare(
          `UPDATE expenses
           SET amount = CASE
             WHEN amount = ? AND updated_at = ? AND split_mode = ? AND paid_by = ? AND deleted_at IS ?
             THEN amount ELSE 0 END
           WHERE id = ? AND room_id = ?`,
        )
        .bind(
          expense.amount,
          expense.updatedAt,
          expense.splitMode,
          expense.paidBy,
          expense.deletedAt,
          expense.id,
          input.roomId,
        ),
    );

    if (allocations) {
      const placeholders = allocations.map(() => '(?, ?, ?, ?)').join(', ');
      const values = allocations.flatMap(({ memberId, value, amount }) => [expense.id, memberId, value, amount]);
      statements.push(
        db
          .prepare(`INSERT INTO expense_splits (expense_id, member_id, value, amount) VALUES ${placeholders}`)
          .bind(...values),
      );
    }

    const paidBy = expense.paidBy === input.sourceMemberId ? input.targetMemberId : expense.paidBy;
    if (
      expense.kind === 'transfer' &&
      expense.deletedAt === null &&
      mergedSplits.some((split) => split.memberId === paidBy)
    ) {
      archivedTransferIds.push(expense.id);
      statements.push(
        db.prepare('UPDATE expenses SET deleted_at = ? WHERE id = ? AND room_id = ? AND deleted_at IS NULL')
          .bind(now, expense.id, input.roomId),
      );
    }
  }

  statements.push(
    db.prepare('UPDATE expenses SET paid_by = ? WHERE room_id = ? AND paid_by = ?')
      .bind(input.targetMemberId, input.roomId, input.sourceMemberId),
    db.prepare('UPDATE expenses SET created_by = ? WHERE room_id = ? AND created_by = ?')
      .bind(input.targetMemberId, input.roomId, input.sourceMemberId),
    db.prepare('UPDATE activity SET member_id = ? WHERE room_id = ? AND member_id = ?')
      .bind(input.targetMemberId, input.roomId, input.sourceMemberId),
    db.prepare('INSERT INTO activity (id, room_id, member_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(
        newId(),
        input.roomId,
        input.actorMemberId === input.sourceMemberId ? input.targetMemberId : input.actorMemberId,
        'member_merged',
        JSON.stringify({
          sourceName: input.sourceName,
          targetName: input.targetName,
          archivedTransfers: archivedTransferIds.length,
        }),
        now,
      ),
    db.prepare('DELETE FROM members WHERE id = ? AND room_id = ?').bind(input.sourceMemberId, input.roomId),
  );

  try {
    await db.batch(statements);
  } catch (error) {
    throw new MergeBatchError(error);
  }

  return { archivedTransfers: archivedTransferIds.length };
}
