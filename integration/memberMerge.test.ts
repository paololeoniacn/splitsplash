import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { computeBalances } from '../shared/balances';
import type { Activity, Expense, RoomState } from '../shared/types';
import worker from '../worker/index';

async function call<T>(path: string, options: { method?: string; token?: string; body?: unknown } = {}) {
  const headers = new Headers();
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://splitsplash.test${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { response, data: (await response.json()) as T };
}

async function createRoom(name = 'Owner') {
  const result = await call<{ roomId: string; token: string; passphrase: string }>('/api/rooms', {
    method: 'POST',
    body: { name: 'Merge test', currency: 'EUR', member: { name, animal: 'fox' } },
  });
  expect(result.response.status).toBe(201);
  return result.data;
}

async function addMember(roomId: string, token: string, name: string, animal: string) {
  const result = await call<{ id: string }>(`/api/room/members`, {
    method: 'POST',
    token,
    body: { name, animal },
  });
  expect(result.response.status).toBe(201);
  return result.data.id;
}

async function claimMember(passphrase: string, memberId: string) {
  const result = await call<{ roomId: string; token: string }>('/api/join', {
    method: 'POST',
    body: { passphrase, memberId },
  });
  expect(result.response.status).toBe(200);
  return result.data.token;
}

async function addExpense(
  roomId: string,
  token: string,
  title: string,
  kind: 'expense' | 'transfer',
  amount: number,
  paidBy: string,
  mode: 'equal' | 'exact' | 'shares' | 'percent',
  entries: { memberId: string; value: number }[],
) {
  return call<{ id: string }>(`/api/room/expenses`, {
    method: 'POST',
    token,
    body: { kind, title, note: '', category: 'other', amount, paidBy, date: '2026-12-07', split: { mode, entries } },
  });
}

describe('POST /api/room/members/merge', () => {
  it('merges references, recalculates splits, and archives self-transfers', async () => {
    const room = await createRoom();
    const sourceId = await addMember(room.roomId, room.token, 'Duplicate', 'otter');
    const targetId = await addMember(room.roomId, room.token, 'Partner', 'bear');
    const otherId = await addMember(room.roomId, room.token, 'Friend', 'owl');
    const sourceToken = await claimMember(room.passphrase, sourceId);

    const equal = await addExpense(room.roomId, room.token, 'equal', 'expense', 1001, sourceId, 'equal', [
      { memberId: sourceId, value: 1 },
      { memberId: targetId, value: 1 },
      { memberId: otherId, value: 1 },
    ]);
    const exact = await addExpense(room.roomId, room.token, 'exact', 'expense', 1000, targetId, 'exact', [
      { memberId: sourceId, value: 200 },
      { memberId: targetId, value: 300 },
      { memberId: otherId, value: 500 },
    ]);
    const shares = await addExpense(room.roomId, room.token, 'shares', 'expense', 1000, targetId, 'shares', [
      { memberId: sourceId, value: 1 },
      { memberId: targetId, value: 2 },
      { memberId: otherId, value: 1 },
    ]);
    const percent = await addExpense(room.roomId, room.token, 'percent', 'expense', 1000, targetId, 'percent', [
      { memberId: sourceId, value: 2500 },
      { memberId: targetId, value: 5000 },
      { memberId: otherId, value: 2500 },
    ]);
    const createdBySource = await addExpense(room.roomId, sourceToken, 'created by source', 'expense', 100, targetId, 'exact', [
      { memberId: targetId, value: 100 },
    ]);
    const deletedExpense = await addExpense(room.roomId, sourceToken, 'deleted expense', 'expense', 1000, sourceId, 'exact', [
      { memberId: sourceId, value: 100 },
      { memberId: targetId, value: 200 },
      { memberId: otherId, value: 700 },
    ]);
    await env.DB.prepare('UPDATE expenses SET deleted_at = ? WHERE id = ?').bind(Date.now(), deletedExpense.data.id).run();
    const selfTransfer = await addExpense(room.roomId, room.token, 'self transfer', 'transfer', 100, sourceId, 'equal', [
      { memberId: targetId, value: 1 },
    ]);
    const reverseSelfTransfer = await addExpense(room.roomId, room.token, 'reverse self transfer', 'transfer', 100, targetId, 'equal', [
      { memberId: sourceId, value: 1 },
    ]);
    expect([
      equal.response.status,
      exact.response.status,
      shares.response.status,
      percent.response.status,
      createdBySource.response.status,
      deletedExpense.response.status,
      selfTransfer.response.status,
      reverseSelfTransfer.response.status,
    ]).toEqual([201, 201, 201, 201, 201, 201, 201, 201]);

    await env.DB.prepare('INSERT INTO vaults (id, recovery_hash, created_at) VALUES (?, ?, ?)').bind('vault-test', 'hash-test', Date.now()).run();
    await env.DB.prepare('INSERT INTO vault_members (vault_id, member_id, created_at) VALUES (?, ?, ?)').bind('vault-test', sourceId, Date.now()).run();

    const merged = await call<{ archivedTransfers: number }>('/api/room/members/merge', {
      method: 'POST',
      token: sourceToken,
      body: { sourceMemberId: sourceId, targetMemberId: targetId, confirmation: ' ConIGLIO ' },
    });

    expect(merged.response.status).toBe(200);
    expect(merged.data.archivedTransfers).toBe(2);
    const roomState = await call<RoomState>('/api/room', { token: room.token });
    expect(roomState.data.members.map((member) => member.id)).not.toContain(sourceId);

    const expenses = await call<{ expenses: Expense[] }>('/api/room/expenses', { token: room.token });
    expect(expenses.data.expenses.map((expense) => expense.title)).not.toContain('self transfer');
    expect(expenses.data.expenses.map((expense) => expense.title)).not.toContain('reverse self transfer');
    expect(expenses.data.expenses.map((expense) => expense.title)).not.toContain('deleted expense');
    for (const id of [equal.data.id, exact.data.id, shares.data.id, percent.data.id, createdBySource.data.id]) {
      const expense = expenses.data.expenses.find((item) => item.id === id)!;
      expect(expense.splits.map((split) => split.memberId)).not.toContain(sourceId);
      expect(expense.splits.reduce((sum, split) => sum + split.amount, 0)).toBe(expense.amount);
    }

    const equalExpense = expenses.data.expenses.find((expense) => expense.id === equal.data.id)!;
    expect(equalExpense.paidBy).toBe(targetId);
    expect(Object.fromEntries(equalExpense.splits.map((split) => [split.memberId, split.amount]))).toEqual({
      [targetId]: 501,
      [otherId]: 500,
    });
    expect(expenses.data.expenses.find((expense) => expense.id === exact.data.id)?.splits.find((split) => split.memberId === targetId)?.amount).toBe(500);
    expect(expenses.data.expenses.find((expense) => expense.id === shares.data.id)?.splits.find((split) => split.memberId === targetId)?.amount).toBe(750);
    expect(expenses.data.expenses.find((expense) => expense.id === percent.data.id)?.splits.find((split) => split.memberId === targetId)?.amount).toBe(750);

    const creator = await env.DB.prepare('SELECT created_by FROM expenses WHERE id = ?').bind(createdBySource.data.id).first<{ created_by: string }>();
    expect(creator?.created_by).toBe(targetId);
    const deletedExpenseRow = await env.DB.prepare('SELECT paid_by, created_by, deleted_at FROM expenses WHERE id = ?')
      .bind(deletedExpense.data.id)
      .first<{ paid_by: string; created_by: string; deleted_at: number | null }>();
    expect(deletedExpenseRow).toMatchObject({ paid_by: targetId, created_by: targetId });
    expect(deletedExpenseRow?.deleted_at).not.toBeNull();
    const deletedExpenseSplits = await env.DB.prepare('SELECT member_id, amount FROM expense_splits WHERE expense_id = ?')
      .bind(deletedExpense.data.id)
      .all<{ member_id: string; amount: number }>();
    expect(deletedExpenseSplits.results.map((split) => split.member_id)).not.toContain(sourceId);
    expect(deletedExpenseSplits.results.find((split) => split.member_id === targetId)?.amount).toBe(300);
    for (const id of [selfTransfer.data.id, reverseSelfTransfer.data.id]) {
      const archived = await env.DB.prepare('SELECT paid_by, deleted_at FROM expenses WHERE id = ?')
        .bind(id)
        .first<{ paid_by: string; deleted_at: number | null }>();
      expect(archived?.paid_by).toBe(targetId);
      expect(archived?.deleted_at).not.toBeNull();
    }
    const sourceTokenCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM member_tokens WHERE member_id = ?').bind(sourceId).first<{ n: number }>();
    const sourceVaultCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM vault_members WHERE member_id = ?').bind(sourceId).first<{ n: number }>();
    expect(sourceTokenCount?.n).toBe(0);
    expect(sourceVaultCount?.n).toBe(0);

    const activity = await call<{ activity: Activity[] }>('/api/room/activity', { token: room.token });
    expect(activity.data.activity.some((entry) => entry.type === 'member_claimed' && entry.memberId === targetId)).toBe(true);
    expect(activity.data.activity.some((entry) => entry.type === 'member_merged')).toBe(true);
    expect(activity.data.activity.find((entry) => entry.type === 'member_claimed')?.payload).toEqual({ name: 'Duplicate' });

    const balances = computeBalances(
      roomState.data.members.map((member) => member.id),
      expenses.data.expenses.map((expense) => ({
        kind: expense.kind,
        amount: expense.amount,
        paidBy: expense.paidBy,
        splits: expense.splits.map(({ memberId, amount }) => ({ memberId, amount })),
      })),
    );
    expect([...balances.values()].reduce((sum, amount) => sum + amount, 0)).toBe(0);
  });

  it('rejects invalid confirmation and member IDs without changing the room', async () => {
    const room = await createRoom();
    const sourceId = await addMember(room.roomId, room.token, 'Source', 'otter');
    const targetId = await addMember(room.roomId, room.token, 'Target', 'bear');
    const otherRoom = await createRoom('Other owner');
    const foreignId = await addMember(otherRoom.roomId, otherRoom.token, 'Foreign', 'owl');

    for (const [body, status, error] of [
      [{ sourceMemberId: sourceId, targetMemberId: targetId }, 400, 'invalid_input'],
      [{ sourceMemberId: sourceId, targetMemberId: targetId, confirmation: 'wrong' }, 400, 'invalid_merge_confirmation'],
      [{ sourceMemberId: sourceId, targetMemberId: sourceId, confirmation: 'coniglio' }, 400, 'same_member'],
      [{ sourceMemberId: 'missing', targetMemberId: targetId, confirmation: 'coniglio' }, 404, 'member_not_found'],
      [{ sourceMemberId: sourceId, targetMemberId: foreignId, confirmation: 'coniglio' }, 404, 'member_not_found'],
    ] as const) {
      const result = await call('/api/room/members/merge', { method: 'POST', token: room.token, body });
      expect(result.response.status).toBe(status);
      expect(result.data).toEqual({ error });
      const state = await call<RoomState>('/api/room', { token: room.token });
      expect(state.data.members.map((member) => member.id)).toContain(sourceId);
      expect(state.data.members.map((member) => member.id)).toContain(targetId);
    }
  });

  it('rolls back the merge and returns merge_failed when a database statement fails', async () => {
    const room = await createRoom();
    const sourceId = await addMember(room.roomId, room.token, 'Source', 'otter');
    const targetId = await addMember(room.roomId, room.token, 'Target', 'bear');
    await env.DB.prepare("CREATE TRIGGER fail_member_merge BEFORE DELETE ON members BEGIN SELECT RAISE(ABORT, 'test failure'); END").run();

    try {
      const result = await call('/api/room/members/merge', {
        method: 'POST',
        token: room.token,
        body: { sourceMemberId: sourceId, targetMemberId: targetId, confirmation: 'coniglio' },
      });

      expect(result.response.status).toBe(500);
      expect(result.data).toEqual({ error: 'merge_failed' });
      const state = await call<RoomState>('/api/room', { token: room.token });
      expect(state.data.members.map((member) => member.id)).toContain(sourceId);
    } finally {
      await env.DB.prepare('DROP TRIGGER fail_member_merge').run();
    }
  });

  it('rejects a merge when an affected expense changes after its splits are read', async () => {
    const room = await createRoom();
    const sourceId = await addMember(room.roomId, room.token, 'Source', 'otter');
    const targetId = await addMember(room.roomId, room.token, 'Target', 'bear');
    const expense = await addExpense(room.roomId, room.token, 'Concurrent edit', 'expense', 1000, sourceId, 'exact', [
      { memberId: sourceId, value: 500 },
      { memberId: targetId, value: 500 },
    ]);
    const before = await env.DB.prepare('SELECT amount, updated_at FROM expenses WHERE id = ?')
      .bind(expense.data.id)
      .first<{ amount: number; updated_at: number }>();
    await env.DB.prepare(
      'CREATE TRIGGER change_expense_during_merge AFTER DELETE ON expense_splits BEGIN UPDATE expenses SET amount = amount + 1, updated_at = updated_at + 1 WHERE id = OLD.expense_id; END',
    ).run();

    try {
      const result = await call('/api/room/members/merge', {
        method: 'POST',
        token: room.token,
        body: { sourceMemberId: sourceId, targetMemberId: targetId, confirmation: 'coniglio' },
      });

      expect(result.response.status).toBe(500);
      expect(result.data).toEqual({ error: 'merge_failed' });
      const after = await env.DB.prepare('SELECT amount, updated_at FROM expenses WHERE id = ?')
        .bind(expense.data.id)
        .first<{ amount: number; updated_at: number }>();
      expect(after).toEqual(before);
      const splits = await env.DB.prepare('SELECT member_id, amount FROM expense_splits WHERE expense_id = ?')
        .bind(expense.data.id)
        .all<{ member_id: string; amount: number }>();
      expect(splits.results.map((split) => split.member_id)).toContain(sourceId);
      const state = await call<RoomState>('/api/room', { token: room.token });
      expect(state.data.members.map((member) => member.id)).toContain(sourceId);
    } finally {
      await env.DB.prepare('DROP TRIGGER change_expense_during_merge').run();
    }
  });
});

describe('PATCH /api/room/note', () => {
  it('shares one text note between members of a room and isolates other rooms', async () => {
    const room = await createRoom();
    const other = await createRoom('Other owner');
    const friendId = await addMember(room.roomId, room.token, 'Friend', 'owl');
    const friendToken = await claimMember(room.passphrase, friendId);

    const initial = await call<RoomState>('/api/room', { token: room.token });
    expect(initial.data.room.note).toBe('');

    const saved = await call<{ note: string }>('/api/room/note', { method: 'PATCH', token: room.token, body: { note: 'Riga 1\nRiga 2' } });
    expect(saved.response.status).toBe(200);
    expect(saved.data).toEqual({ note: 'Riga 1\nRiga 2' });

    const seen = await call<RoomState>('/api/room', { token: friendToken });
    expect(seen.data.room.note).toBe('Riga 1\nRiga 2');
    const isolated = await call<RoomState>('/api/room', { token: other.token });
    expect(isolated.data.room.note).toBe('');

    const markup = '<img src=x onerror=alert(1)>';
    await call('/api/room/note', { method: 'PATCH', token: friendToken, body: { note: markup } });
    expect((await call<RoomState>('/api/room', { token: room.token })).data.room.note).toBe(markup);

    const cleared = await call<{ note: string }>('/api/room/note', { method: 'PATCH', token: room.token, body: { note: '  ' } });
    expect(cleared.data).toEqual({ note: '' });
    expect((await call<RoomState>('/api/room', { token: friendToken })).data.room.note).toBe('');
  });

  it('rejects notes over 500 characters and requests without a token', async () => {
    const room = await createRoom();
    await call('/api/room/note', { method: 'PATCH', token: room.token, body: { note: 'ok' } });
    const tooLong = await call('/api/room/note', { method: 'PATCH', token: room.token, body: { note: 'a'.repeat(501) } });
    expect(tooLong.response.status).toBe(400);
    const edge = await call('/api/room/note', { method: 'PATCH', token: room.token, body: { note: 'a'.repeat(500) } });
    expect(edge.response.status).toBe(200);
    const anonymous = await call('/api/room/note', { method: 'PATCH', body: { note: 'x' } });
    expect(anonymous.response.status).toBe(401);
    expect((await call<RoomState>('/api/room', { token: room.token })).data.room.note).toBe('a'.repeat(500));
  });
});
