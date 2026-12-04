const test = require('node:test');
const assert = require('node:assert/strict');
const { planSyncMerge, isSyncableKey } = require('../cloud-sync.js');

const userId = 'user-123';
const now = '2026-12-05T10:00:00.000Z';

test('new local data is uploaded during first-device migration', () => {
  const plan = planSyncMerge({
    pocket_save_goals: { exists: true, value: '[{"id":"1"}]', meta: null }
  }, [], userId, now);

  assert.equal(plan.uploads.length, 1);
  assert.equal(plan.uploads[0].data_key, 'pocket_save_goals');
  assert.equal(plan.uploads[0].data_value, '[{"id":"1"}]');
  assert.equal(plan.uploads[0].user_id, userId);
  assert.equal(plan.uploads[0].is_deleted, false);
  assert.equal(plan.uploads[0].client_updated_at, now);
});

test('cloud data restores to a clean device with no local copy', () => {
  const plan = planSyncMerge({}, [{
    data_key: 'pocket_save_goals',
    data_value: 'new-cloud-value',
    is_deleted: false,
    client_updated_at: '2026-12-05T09:00:00.000Z'
  }], userId, now);

  assert.equal(plan.uploads.length, 0);
  assert.equal(plan.applyRemote.length, 1);
  assert.equal(plan.applyRemote[0].data_value, 'new-cloud-value');
});

test('divergent untracked local data is surfaced as a conflict, not overwritten', () => {
  const plan = planSyncMerge({
    pocket_save_goals: { exists: true, value: 'old-local-value', meta: null }
  }, [{
    data_key: 'pocket_save_goals',
    data_value: 'new-cloud-value',
    is_deleted: false,
    client_updated_at: '2026-12-05T09:00:00.000Z'
  }], userId, now);

  assert.equal(plan.uploads.length, 0);
  assert.equal(plan.applyRemote.length, 0);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].local_value, 'old-local-value');
  assert.equal(plan.conflicts[0].remote_value, 'new-cloud-value');
});

test('newer local edit wins over an older cloud row', () => {
  const plan = planSyncMerge({
    pocket_save_goals: {
      exists: true,
      value: 'new-local-value',
      meta: { updatedAt: '2026-12-05T09:30:00.000Z', deleted: false }
    }
  }, [{
    data_key: 'pocket_save_goals',
    data_value: 'old-cloud-value',
    is_deleted: false,
    client_updated_at: '2026-12-05T09:00:00.000Z'
  }], userId, now);

  assert.equal(plan.applyRemote.length, 0);
  assert.equal(plan.uploads.length, 1);
  assert.equal(plan.uploads[0].data_value, 'new-local-value');
});

test('a newer local deletion is uploaded as a tombstone', () => {
  const plan = planSyncMerge({
    'pocket_save_2026-12-04': {
      exists: false,
      value: null,
      meta: { updatedAt: '2026-12-05T09:30:00.000Z', deleted: true }
    }
  }, [{
    data_key: 'pocket_save_2026-12-04',
    data_value: '{"savedAmount":100000}',
    is_deleted: false,
    client_updated_at: '2026-12-05T09:00:00.000Z'
  }], userId, now);

  assert.equal(plan.uploads.length, 1);
  assert.equal(plan.uploads[0].is_deleted, true);
  assert.equal(plan.uploads[0].data_value, null);
});

test('cloud tombstones are applied locally', () => {
  const plan = planSyncMerge({}, [{
    data_key: 'pocket_save_2026-12-04',
    data_value: null,
    is_deleted: true,
    client_updated_at: '2026-12-05T09:00:00.000Z'
  }], userId, now);

  assert.equal(plan.applyRemote.length, 1);
  assert.equal(plan.applyRemote[0].is_deleted, true);
});

test('bank profile and pending bank-transfer state never sync to cloud', () => {
  assert.equal(isSyncableKey('pocket_save_goals'), true);
  assert.equal(isSyncableKey('pocket_save_profile'), false);
  assert.equal(isSyncableKey('pocket_save_pending_bank_transfer'), false);
  assert.equal(isSyncableKey('arbitrary_key'), false);
});

test('local timestamps always advance beyond the last cloud version', () => {
  const next = require('../cloud-sync.js').nextTimestamp(
    '2026-12-05T10:00:00.000Z',
    Date.parse('2026-12-05T09:00:00.000Z')
  );
  assert.equal(next, '2026-12-05T10:00:00.001Z');
});

class MemoryStorage {
  constructor() { this.values = new Map(); }
  get length() { return this.values.size; }
  key(index) { return [...this.values.keys()][index] ?? null; }
  getItem(key) { return this.values.has(key) ? this.values.get(key) : null; }
  setItem(key, value) { this.values.set(String(key), String(value)); }
  removeItem(key) { this.values.delete(String(key)); }
}

function createFakeSupabase(cloudRows) {
  return {
    from() {
      const filter = { userId: null, keys: null };
      return {
        select() { return this; },
        eq(column, value) { if (column === 'user_id') filter.userId = value; return this; },
        in(column, values) { if (column === 'data_key') filter.keys = new Set(values); return this; },
        upsert(rows) {
          rows.forEach(row => cloudRows.set(row.user_id + '|' + row.data_key, { ...row }));
          return Promise.resolve({ error: null });
        },
        then(resolve, reject) {
          const result = [...cloudRows.values()].filter(row =>
            (!filter.userId || row.user_id === filter.userId)
            && (!filter.keys || filter.keys.has(row.data_key))
          );
          return Promise.resolve({ data: result, error: null }).then(resolve, reject);
        }
      };
    }
  };
}

test('a device can explicitly keep its untracked local version', async () => {
  const { create } = require('../cloud-sync.js');
  const cloudRows = new Map();
  const supabase = createFakeSupabase(cloudRows);
  const localUser = 'user-conflict-test';
  const prefix = 'pocket_save_user_' + localUser + '::';
  cloudRows.set(localUser + '|pocket_save_goals', {
    user_id: localUser,
    data_key: 'pocket_save_goals',
    data_value: 'cloud-version',
    is_deleted: false,
    client_updated_at: '2026-12-05T09:00:00.000Z'
  });
  const local = new MemoryStorage();
  local.setItem(prefix + 'pocket_save_goals', 'device-version');
  const sync = create({ supabase, storage: local });
  await sync.start(localUser, prefix);

  assert.equal(local.getItem(prefix + 'pocket_save_goals'), 'device-version');
  assert.equal(sync.getStatus().pendingConflicts, 1);

  await sync.resolveConflicts('local');
  sync.stop();
  assert.equal(cloudRows.get(localUser + '|pocket_save_goals').data_value, 'device-version');
});

test('a device can explicitly restore the cloud version', async () => {
  const { create } = require('../cloud-sync.js');
  const cloudRows = new Map();
  const supabase = createFakeSupabase(cloudRows);
  const localUser = 'user-cloud-choice-test';
  const prefix = 'pocket_save_user_' + localUser + '::';
  cloudRows.set(localUser + '|pocket_save_goals', {
    user_id: localUser,
    data_key: 'pocket_save_goals',
    data_value: 'cloud-version',
    is_deleted: false,
    client_updated_at: '2026-12-05T09:00:00.000Z'
  });
  const local = new MemoryStorage();
  local.setItem(prefix + 'pocket_save_goals', 'device-version');
  const sync = create({ supabase, storage: local });
  await sync.start(localUser, prefix);

  assert.equal(local.getItem(prefix + 'pocket_save_goals'), 'device-version');
  await sync.resolveConflicts('cloud');
  sync.stop();
  assert.equal(local.getItem(prefix + 'pocket_save_goals'), 'cloud-version');
});

test('two devices sync data and propagate a deletion tombstone', async () => {
  const { create } = require('../cloud-sync.js');
  const cloudRows = new Map();
  const supabase = createFakeSupabase(cloudRows);
  const userId = 'user-sync-test';
  const prefix = 'pocket_save_user_' + userId + '::';
  const firstDevice = new MemoryStorage();
  firstDevice.setItem(prefix + 'pocket_save_goals', '[{"id":"goal-1"}]');

  const firstSync = create({ supabase, storage: firstDevice });
  await firstSync.start(userId, prefix);
  assert.equal(cloudRows.get(userId + '|pocket_save_goals').is_deleted, false);

  const secondDevice = new MemoryStorage();
  const secondSync = create({ supabase, storage: secondDevice });
  await secondSync.start(userId, prefix);
  assert.equal(secondDevice.getItem(prefix + 'pocket_save_goals'), '[{"id":"goal-1"}]');

  secondDevice.removeItem(prefix + 'pocket_save_goals');
  secondSync.markLocalChange('pocket_save_goals', true);
  await secondSync.syncNow();
  secondSync.stop();

  const tombstone = cloudRows.get(userId + '|pocket_save_goals');
  assert.equal(tombstone.is_deleted, true);
  assert.equal(tombstone.data_value, null);

  const firstSyncAgain = create({ supabase, storage: firstDevice });
  await firstSyncAgain.start(userId, prefix);
  assert.equal(firstDevice.getItem(prefix + 'pocket_save_goals'), null);
  firstSyncAgain.stop();
  firstSync.stop();
});