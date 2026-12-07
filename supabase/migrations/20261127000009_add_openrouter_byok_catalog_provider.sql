-- OpenRouter is a separate BYOK aggregator identity. Registering it only
-- enables fixed-host key verification and account model discovery; it does
-- not create upstream identities, endpoint approvals, capabilities, tariffs,
-- route entitlements, or permission to send user prompts.
begin;

insert into public.registry_providers (provider_key, display_name)
values ('openrouter', 'OpenRouter')
on conflict (provider_key) do nothing;

commit;
