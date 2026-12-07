begin;

-- Catalog and key-verification support only. This does not create an inference
-- adapter, model deployment, capability/tariff evidence, route, or permission.
insert into public.registry_providers (provider_key, display_name)
values ('cerebras', 'Cerebras')
on conflict (provider_key) do nothing;

commit;
