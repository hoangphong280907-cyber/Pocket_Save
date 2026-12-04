(function (root, factory) {
    const api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    root.PocketSaveCloudSync = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    'use strict';

    const TABLE = 'user_app_data';
    const META_PREFIX = 'pocket_save_cloud_meta::';
    const LAST_SYNC_PREFIX = 'pocket_save_cloud_last_sync::';
    const EXCLUDED_KEYS = new Set([
        'pocket_save_profile',
        'pocket_save_pending_bank_transfer'
    ]);

    function isSyncableKey(key) {
        return typeof key === 'string'
            && /^pocket_save_[A-Za-z0-9_-]{1,100}$/.test(key)
            && !EXCLUDED_KEYS.has(key);
    }

    function validIso(value) {
        const ms = Date.parse(value || '');
        return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    }

    function nextTimestamp(previousIso, nowMs) {
        const previousMs = Date.parse(previousIso || '') || 0;
        return new Date(Math.max(Number(nowMs) || Date.now(), previousMs + 1)).toISOString();
    }

    function planSyncMerge(localEntries, remoteRows, userId, nowIso) {
        const remoteByKey = new Map((remoteRows || []).map(row => [row.data_key, row]));
        const allKeys = new Set([
            ...Object.keys(localEntries || {}),
            ...remoteByKey.keys()
        ]);
        const uploads = [];
        const applyRemote = [];
        const conflicts = [];

        for (const key of allKeys) {
            if (!isSyncableKey(key)) continue;
            const local = localEntries[key] || null;
            const remote = remoteByKey.get(key) || null;
            const localTime = local && local.meta
                ? Date.parse(local.meta.updatedAt || '') || 0
                : 0;
            const remoteTime = remote
                ? Date.parse(remote.client_updated_at || '') || 0
                : 0;

            if (remote) {
                // Existing device data with no sync metadata may be an
                // independent history from another device. Never overwrite it
                // silently when the cloud copy differs.
                const untrackedConflict = local && local.exists && !local.meta
                    && (remote.is_deleted || local.value !== remote.data_value);
                const baseTime = local && local.meta
                    ? Date.parse(local.meta.baseUpdatedAt || local.meta.syncedAt || local.meta.updatedAt || '') || 0
                    : 0;
                const concurrentEditConflict = local && local.exists && local.meta
                    && local.meta.dirty && baseTime > 0 && remoteTime > baseTime
                    && (remote.is_deleted || local.value !== remote.data_value);

                if (untrackedConflict || concurrentEditConflict) {
                    conflicts.push({
                        data_key: key,
                        local_value: local.value,
                        remote_value: remote.data_value,
                        remote_is_deleted: Boolean(remote.is_deleted),
                        remote_client_updated_at: validIso(remote.client_updated_at) || nowIso
                    });
                } else if (local && local.meta
                    && (local.meta.dirty || localTime > remoteTime)
                    && (remote.is_deleted || local.value !== remote.data_value)) {
                    // The cloud row has not changed since this device's last
                    // confirmed sync. Advance from the server version so a
                    // slow device clock cannot discard an intentional edit.
                    const timestamp = local.meta.dirty
                        ? new Date(Math.max(Date.parse(local.meta.updatedAt || '') || 0, remoteTime + 1, Date.parse(nowIso) || 0)).toISOString()
                        : (validIso(local.meta.updatedAt) || nowIso);
                    uploads.push({
                        user_id: userId,
                        data_key: key,
                        data_value: local.meta.deleted ? null : local.value,
                        is_deleted: Boolean(local.meta.deleted),
                        client_updated_at: timestamp
                    });
                } else {
                    applyRemote.push({
                        data_key: key,
                        data_value: remote.data_value,
                        is_deleted: Boolean(remote.is_deleted),
                        client_updated_at: validIso(remote.client_updated_at) || nowIso
                    });
                }
            } else if (local && (local.exists || (local.meta && local.meta.deleted))) {
                const timestamp = local.meta && local.meta.dirty
                    ? new Date(Math.max(Date.parse(local.meta.updatedAt || '') || 0, Date.parse(nowIso) || 0)).toISOString()
                    : (validIso(local.meta && local.meta.updatedAt) || nowIso);
                uploads.push({
                    user_id: userId,
                    data_key: key,
                    data_value: local.meta && local.meta.deleted ? null : local.value,
                    is_deleted: Boolean(local.meta && local.meta.deleted),
                    client_updated_at: timestamp
                });
            }
        }

        return { uploads, applyRemote, conflicts };
    }

    function create(options) {
        const supabase = options && options.supabase;
        const storage = options && options.storage;
        const onStatus = options && typeof options.onStatus === 'function'
            ? options.onStatus
            : function () {};
        const state = {
            userId: null,
            storagePrefix: null,
            metaPrefix: null,
            started: false,
            busy: false,
            promise: null,
            timer: null,
            queued: false,
            lastSyncedAt: null,
            pendingConflicts: []
        };

        if (!supabase || !storage) {
            throw new Error('Cloud sync requires a Supabase client and localStorage.');
        }

        function emit(status, message) {
            onStatus({
                status,
                message,
                lastSyncedAt: state.lastSyncedAt
            });
        }

        function metaStorageKey(key) {
            return state.metaPrefix + encodeURIComponent(key);
        }

        function readMeta(key) {
            try {
                const raw = storage.getItem(metaStorageKey(key));
                return raw ? JSON.parse(raw) : null;
            } catch (_) {
                return null;
            }
        }

        function writeMeta(key, meta) {
            storage.setItem(metaStorageKey(key), JSON.stringify(meta));
        }

        function markLocalChange(key, deleted) {
            if (!state.started || !isSyncableKey(key)) return;
            const previous = readMeta(key);
            const baseUpdatedAt = previous && previous.dirty
                ? (previous.baseUpdatedAt || previous.syncedAt || previous.updatedAt)
                : (previous && (previous.syncedAt || previous.updatedAt));
            writeMeta(key, {
                // Preserve the last confirmed cloud version as the conflict base.
                updatedAt: nextTimestamp(previous && previous.updatedAt, Date.now()),
                baseUpdatedAt: baseUpdatedAt || null,
                syncedAt: previous && previous.syncedAt || null,
                dirty: true,
                deleted: Boolean(deleted)
            });
            schedule();
        }

        function collectLocalEntries() {
            const entries = {};
            for (let i = 0; i < storage.length; i++) {
                const fullKey = storage.key(i);
                if (!fullKey || !fullKey.startsWith(state.storagePrefix)) continue;
                const key = fullKey.slice(state.storagePrefix.length);
                if (!isSyncableKey(key)) continue;
                entries[key] = {
                    exists: true,
                    value: storage.getItem(fullKey),
                    meta: readMeta(key)
                };
            }

            for (let i = 0; i < storage.length; i++) {
                const fullKey = storage.key(i);
                if (!fullKey || !fullKey.startsWith(state.metaPrefix)) continue;
                let key = '';
                try {
                    key = decodeURIComponent(fullKey.slice(state.metaPrefix.length));
                } catch (_) {
                    continue;
                }
                if (!isSyncableKey(key) || entries[key]) continue;
                const meta = readMeta(key);
                if (meta && meta.deleted) {
                    entries[key] = { exists: false, value: null, meta };
                }
            }
            return entries;
        }

        function applyRemoteEntries(rows) {
            rows.forEach(row => {
                const localKey = state.storagePrefix + row.data_key;
                if (row.is_deleted) storage.removeItem(localKey);
                else storage.setItem(localKey, row.data_value);
                writeMeta(row.data_key, {
                    updatedAt: row.client_updated_at,
                    syncedAt: row.client_updated_at,
                    baseUpdatedAt: row.client_updated_at,
                    dirty: false,
                    deleted: Boolean(row.is_deleted)
                });
            });
        }

        async function fetchRemoteEntries() {
            const { data, error } = await supabase
                .from(TABLE)
                .select('data_key,data_value,is_deleted,client_updated_at')
                .eq('user_id', state.userId);
            if (error) throw error;
            return Array.isArray(data) ? data : [];
        }

        async function uploadEntries(entries) {
            for (let start = 0; start < entries.length; start += 50) {
                const batch = entries.slice(start, start + 50);
                const { error } = await supabase
                    .from(TABLE)
                    .upsert(batch, { onConflict: 'user_id,data_key' });
                if (error) throw error;
            }
        }

        async function runSync() {
            if (!state.started || !state.userId) return false;
            emit('syncing', 'Đang đồng bộ dữ liệu tiết kiệm…');
            const userId = state.userId;
            const remoteRows = await fetchRemoteEntries();
            if (!state.started || state.userId !== userId) return false;

            const localEntries = collectLocalEntries();
            const plan = planSyncMerge(
                localEntries,
                remoteRows,
                userId,
                new Date().toISOString()
            );

            state.pendingConflicts = plan.conflicts || [];
            if (plan.applyRemote.length) applyRemoteEntries(plan.applyRemote);
            if (plan.uploads.length) await uploadEntries(plan.uploads);
            if (!state.started || state.userId !== userId) return false;

            // Read-after-write verification catches missing grants, RLS mistakes,
            // and stale writes rejected by the database timestamp guard.
            if (plan.uploads.length) {
                const keys = plan.uploads.map(row => row.data_key);
                const { data, error } = await supabase
                    .from(TABLE)
                    .select('data_key,client_updated_at')
                    .eq('user_id', userId)
                    .in('data_key', keys);
                if (error) throw error;
                const verified = new Map((data || []).map(row => [row.data_key, row]));
                const incomplete = plan.uploads.some(row => {
                    const stored = verified.get(row.data_key);
                    return !stored || (Date.parse(stored.client_updated_at || '') || 0)
                        < (Date.parse(row.client_updated_at) || 0);
                });
                // Record the server-accepted version locally. Without this
                // metadata, an already-migrated device could look like an
                // untracked legacy copy and raise a false conflict on deletes.
                plan.uploads.forEach(row => {
                    const stored = verified.get(row.data_key);
                    if (stored
                        && (Date.parse(stored.client_updated_at || '') || 0)
                            >= (Date.parse(row.client_updated_at) || 0)) {
                        writeMeta(row.data_key, {
                            updatedAt: stored.client_updated_at,
                            syncedAt: stored.client_updated_at,
                            baseUpdatedAt: stored.client_updated_at,
                            dirty: false,
                            deleted: Boolean(row.is_deleted)
                        });
                    }
                });
                if (incomplete) {
                    state.queued = true;
                }
            }

            state.lastSyncedAt = new Date().toISOString();
            try {
                storage.setItem(LAST_SYNC_PREFIX + userId, state.lastSyncedAt);
            } catch (_) {}
            if (state.pendingConflicts.length) {
                emit('conflict', 'Phát hiện ' + state.pendingConflicts.length + ' mục dữ liệu cũ trên thiết bị khác với cloud. Hãy chọn bản muốn giữ trước khi tiếp tục.');
            } else {
                emit('success', 'Dữ liệu tiết kiệm đã được đồng bộ.');
            }
            return true;
        }

        async function resolveConflicts(choice) {
            if (!state.pendingConflicts.length) return true;
            const conflicts = state.pendingConflicts.slice();
            if (choice === 'local') {
                conflicts.forEach(conflict => {
                    writeMeta(conflict.data_key, {
                        updatedAt: nextTimestamp(conflict.remote_client_updated_at, Date.now()),
                        baseUpdatedAt: conflict.remote_client_updated_at,
                        syncedAt: conflict.remote_client_updated_at,
                        dirty: true,
                        deleted: false
                    });
                });
                state.pendingConflicts = [];
                emit('syncing', 'Đang giữ dữ liệu trên thiết bị này và tải lên cloud…');
                return syncNow();
            }
            if (choice === 'cloud') {
                applyRemoteEntries(conflicts.map(conflict => ({
                    data_key: conflict.data_key,
                    data_value: conflict.remote_value,
                    is_deleted: conflict.remote_is_deleted,
                    client_updated_at: conflict.remote_client_updated_at
                })));
                state.pendingConflicts = [];
                state.lastSyncedAt = new Date().toISOString();
                try {
                    storage.setItem(LAST_SYNC_PREFIX + state.userId, state.lastSyncedAt);
                } catch (_) {}
                emit('success', 'Đã chọn dữ liệu cloud cho các mục xung đột.');
                return true;
            }
            throw new Error('Lựa chọn xử lý xung đột không hợp lệ.');
        }

        function syncNow() {
            if (!state.started || !state.userId) {
                emit('idle', 'Đăng nhập để bật đồng bộ dữ liệu.');
                return Promise.resolve(false);
            }
            if (state.timer) {
                root.clearTimeout(state.timer);
                state.timer = null;
            }
            if (state.busy) {
                state.queued = true;
                return state.promise;
            }
            state.busy = true;
            state.promise = runSync()
                .catch(error => {
                    emit('error', 'Đồng bộ chưa thành công. Dữ liệu trên thiết bị vẫn được giữ nguyên. ' + (error && error.message ? error.message : ''));
                    return false;
                })
                .finally(() => {
                    state.busy = false;
                    state.promise = null;
                    if (state.queued && state.started) {
                        state.queued = false;
                        schedule(500);
                    }
                });
            return state.promise;
        }

        function schedule(delay) {
            if (!state.started) return;
            if (state.busy) {
                state.queued = true;
                return;
            }
            if (state.timer) root.clearTimeout(state.timer);
            state.timer = root.setTimeout(() => {
                state.timer = null;
                syncNow();
            }, Number.isFinite(delay) ? delay : 900);
        }

        function onOnline() {
            schedule(300);
        }

        function onFocus() {
            if (!root.document || root.document.visibilityState === 'visible') schedule(300);
        }

        function onVisibilityChange() {
            if (root.document && root.document.visibilityState === 'visible') schedule(300);
        }

        async function start(userId, storagePrefix) {
            if (!userId || !storagePrefix) return false;
            stop();
            state.userId = userId;
            state.storagePrefix = storagePrefix;
            state.metaPrefix = META_PREFIX + userId + '::';
            state.lastSyncedAt = storage.getItem(LAST_SYNC_PREFIX + userId) || null;
            state.started = true;
            if (typeof root.addEventListener === 'function') {
                root.addEventListener('online', onOnline);
                root.addEventListener('focus', onFocus);
            }
            if (root.document && typeof root.document.addEventListener === 'function') {
                root.document.addEventListener('visibilitychange', onVisibilityChange);
            }
            return syncNow();
        }

        function stop() {
            if (state.timer) root.clearTimeout(state.timer);
            state.timer = null;
            if (typeof root.removeEventListener === 'function') {
                root.removeEventListener('online', onOnline);
                root.removeEventListener('focus', onFocus);
            }
            if (root.document && typeof root.document.removeEventListener === 'function') {
                root.document.removeEventListener('visibilitychange', onVisibilityChange);
            }
            state.started = false;
            state.userId = null;
            state.storagePrefix = null;
            state.metaPrefix = null;
            state.queued = false;
            state.pendingConflicts = [];
        }

        function getStatus() {
            return {
                started: state.started,
                busy: state.busy,
                userId: state.userId,
                lastSyncedAt: state.lastSyncedAt,
                pendingConflicts: state.pendingConflicts.length
            };
        }

        return {
            start,
            stop,
            schedule,
            syncNow,
            markLocalChange,
            resolveConflicts,
            getStatus
        };
    }

    return {
        create,
        isSyncableKey,
        nextTimestamp,
        planSyncMerge
    };
});