alter table public.user_app_data
    add constraint user_app_data_no_bank_profile
    check (data_key <> 'pocket_save_profile');