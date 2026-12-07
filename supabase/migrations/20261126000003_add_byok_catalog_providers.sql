begin;

-- These identities enable credential management and account-scoped model
-- discovery only. They do not add execution adapters or route approvals.
insert into public.registry_providers (provider_key, display_name)
values
  ('deepseek', 'DeepSeek'),
  ('groq', 'Groq'),
  ('mistral', 'Mistral')
on conflict (provider_key) do nothing;

commit;
