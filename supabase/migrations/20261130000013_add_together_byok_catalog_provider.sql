-- Together has its own account-scoped catalog identity. This enables
-- workspace credential verification and model discovery only; it does not
-- approve any model, deployment, endpoint, tariff, entitlement, or route.
begin;

insert into public.registry_providers (provider_key, display_name)
values ('together', 'Together AI')
on conflict (provider_key) do nothing;

commit;
