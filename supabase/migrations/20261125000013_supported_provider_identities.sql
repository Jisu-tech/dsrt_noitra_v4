-- Register only providers with shipped, independently versioned request
-- adapters. This enables BYOK credential management; it does not create model
-- identities, tariffs, route approvals, or permission to send user prompts.
insert into public.registry_providers (provider_key, display_name)
values
  ('openai', 'OpenAI'),
  ('anthropic', 'Anthropic')
on conflict (provider_key) do nothing;
