begin;

-- These identities enable credential management and account-scoped model
-- discovery only. They do not add execution adapters or route approvals.
insert into public.registry_providers (provider_key, display_name)
values
  ('cohere', 'Cohere'),
  ('xai', 'xAI')
on conflict (provider_key) do nothing;

commit;
