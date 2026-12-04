create table public.user_app_data (
    user_id uuid not null references auth.users (id) on delete cascade,
    data_key text not null,
    data_value text,
    is_deleted boolean not null default false,
    client_updated_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint user_app_data_pkey primary key (user_id, data_key),
    constraint user_app_data_key_format check (
        data_key ~ '^pocket_save_[A-Za-z0-9_-]{1,100}$'
        and data_key <> 'pocket_save_pending_bank_transfer'
    ),
    constraint user_app_data_value_state check (
        (is_deleted and data_value is null)
        or (not is_deleted and data_value is not null)
    )
);

create index user_app_data_updated_at_idx
    on public.user_app_data (user_id, updated_at desc);

alter table public.user_app_data enable row level security;

revoke all on table public.user_app_data from anon, authenticated;
grant select, insert, update, delete on table public.user_app_data to authenticated;

create policy "Users can read only their app data"
    on public.user_app_data
    for select
    to authenticated
    using ((select auth.uid()) = user_id);

create policy "Users can insert only their app data"
    on public.user_app_data
    for insert
    to authenticated
    with check ((select auth.uid()) = user_id);

create policy "Users can update only their app data"
    on public.user_app_data
    for update
    to authenticated
    using ((select auth.uid()) = user_id)
    with check ((select auth.uid()) = user_id);

create policy "Users can delete only their app data"
    on public.user_app_data
    for delete
    to authenticated
    using ((select auth.uid()) = user_id);

create function public.guard_user_app_data_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
    if tg_op = 'UPDATE' and new.client_updated_at < old.client_updated_at then
        return null;
    end if;

    if new.client_updated_at > pg_catalog.now() + interval '5 minutes' then
        new.client_updated_at := pg_catalog.now();
    end if;

    new.updated_at := pg_catalog.now();
    return new;
end;
$$;

create trigger user_app_data_updated_at_trigger
    before insert or update on public.user_app_data
    for each row
    execute function public.guard_user_app_data_update();

comment on table public.user_app_data is
    'Per-user localStorage key/value mirror used by Pocket Save cloud sync. RLS restricts every row to auth.uid().';