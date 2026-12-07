begin;

-- Fireworks account-model discovery only. This does not authorize an inference
-- endpoint, model deployment, capability, tariff, route, or prompt egress.
insert into public.registry_providers (provider_key, display_name)
values ('fireworks', 'Fireworks AI')
on conflict (provider_key) do nothing;

commit;
