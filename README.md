# Pocket Save

Pocket Save is a mobile-first savings habit app, currently delivered as a static web app / installable PWA.

## Current product areas

- Daily savings challenge with a randomized target (50,000–500,000 VND).
- Long-term savings goals, progress tracking, and contribution allocation.
- Savings journal with date search, month filter, edit/delete, and CSV export.
- Basic analytics and charts.
- Supabase email/password authentication.
- Bank-app handoff through VietQR Deeplink. The app does **not** verify that a transfer reached a bank account.
- Local-first storage, cloud sync for non-sensitive savings data, JSON backup/restore, and PWA offline shell.

## Data storage and privacy

Supabase Auth identifies the user. Savings data is mirrored to `public.user_app_data` and protected by row-level security:

- Every row is owned by `user_id = auth.uid()`.
- The `anon` role has no table privileges.
- The browser uses only the Supabase publishable key; there is no service-role key in the client.
- Sync uses per-key last-write-wins timestamps and deletion tombstones.
- The first signed-in device uploads its existing local savings data when no cloud record exists.
- A clean device restores cloud records. A pre-cloud device with a different local copy is not silently overwritten: the app shows a conflict and lets the user keep the local copy or use the cloud copy.
- After a device has synced, local edits track the last confirmed cloud version. If another device changes the same key while this device is offline, the app asks the user to resolve the conflict rather than discarding either version.
- Deletions sync as tombstones, so a deleted journal record is not restored by another device on its next sync.
- The sync runs at sign-in, after local changes (debounced), when the app returns online / to the foreground, and when the user taps **Đồng bộ ngay**. It is not a continuous realtime subscription.
- Sync uses per-key conflict resolution. Goals are stored as one key, so simultaneous edits to different goals can still cause a whole-goals conflict.

### Data deliberately kept on the device

`pocket_save_profile` contains bank-account details and is excluded from cloud sync by both the client and a database constraint. `pocket_save_pending_bank_transfer` is also local-only.

JSON backup files can include the bank profile because they export the local app data. Keep those files private. The app does not encrypt the bank profile separately in localStorage.

## Supabase setup

Project ref: `tfqtbhdymjrrnyvdljni`.

Migrations are in `supabase/migrations/`. They create the per-user key/value mirror, enable RLS, grant only the authenticated role the required table operations, and explicitly prevent the bank profile from entering cloud sync.

The Supabase client is loaded from a pinned CDN URL in `index.html`. The cloud sync engine lives in `cloud-sync.js`.

## Backup and restore

- **Xuất bản sao lưu JSON** exports app data for the currently signed-in device. It excludes pending bank-transfer state.
- **Khôi phục từ JSON** validates the file and merges it into the current account. A key present in the file overwrites that key; keys absent from the file are left untouched.
- The backup may contain the local bank profile. Do not share it or store it in a public location.
- **Xuất nhật ký CSV** exports the savings journal for spreadsheet use.

## Local tests

Run the sync logic tests with a current Node.js version:

```bash
node --test tests/cloud-sync.test.cjs
```

The tests cover first-device migration, cloud restoration, local/cloud conflict resolution, deletion tombstones, protected local-only keys, and a two-device sync simulation.

## Deployment

GitHub Pages serves the static app. When changing the HTML or cloud-sync engine, bump the Service Worker cache name and the manifest start URL so installed PWAs fetch the new version.
