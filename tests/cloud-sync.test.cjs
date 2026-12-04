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

test('newer cloud data replaces a local copy without sync metadata', () => {
  const plan = planSyncMerge({
    pocket_save_goals: { exists: true, value: 'old-local-value', meta: null }
  }, [{
    data_key: 'pocket_save_goals',
    data_value: 'new-cloud-value',
    is_deleted: false,
    client_updated_at: '2026-12-05T09:00:00.000Z'
  }], userId, now);

  assert.equal(plan.uploads.length, 0);
  assert.equal(plan.applyRemote.length, 1);
  assert.equal(plan.applyRemote[0].data_value, 'new-cloud-value');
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
    pocket_save_2026-12-04: {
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