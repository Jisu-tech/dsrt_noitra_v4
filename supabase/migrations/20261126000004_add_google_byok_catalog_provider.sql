begin;

-- Google Gemini identity for credential verification and model discovery only.
-- No Google inference adapter or route approval is created here.
insert into public.registry_providers (provider_key, display_name)
values ('google', 'Google Gemini')
on conflict (provider_key) do nothing;

commit;
