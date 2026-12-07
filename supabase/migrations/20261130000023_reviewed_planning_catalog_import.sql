begin;

create table private.planning_catalog_import_reviews (
  import_review_id uuid primary key default gen_random_uuid(),
  catalog_revision_id uuid not null unique
    references private.planning_catalog_revisions(catalog_revision_id) on delete restrict,
  catalog_revision text not null check (length(catalog_revision) between 1 and 128),
  catalog_digest text not null check (catalog_digest ~ '^[0-9a-f]{64}$'),
  bundle_digest text not null check (bundle_digest ~ '^[0-9a-f]{64}$'),
  actor_id uuid not null references auth.users(id) on delete restrict,
  workspace_id uuid not null references public.workspaces(id) on delete restrict,
  reason_code text not null check (reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  imported_schema_count integer not null check (imported_schema_count between 0 and 512),
  imported_recipe_count integer not null check (imported_recipe_count between 1 and 128),
  imported_step_count integer not null check (imported_step_count between 1 and 2048),
  imported_template_count integer not null check (imported_template_count between 0 and 768),
  created_at timestamptz not null default clock_timestamp()
);

create trigger planning_catalog_import_reviews_append_only before update or delete
  on private.planning_catalog_import_reviews for each row
  execute function private.reject_planning_catalog_change();
alter table private.planning_catalog_import_reviews enable row level security;
alter table private.planning_catalog_import_reviews force row level security;
revoke all on private.planning_catalog_import_reviews from public, anon, authenticated,
  noitra_web, noitra_worker, noitra_registry_operator;
grant select, insert on private.planning_catalog_import_reviews to noitra_rpc_owner;

create function private.import_reviewed_planning_catalog_v1(
  p_actor_id uuid,
  p_workspace_id uuid,
  p_bundle jsonb,
  p_reason_code text,
  p_confirmation text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_catalog jsonb;
  v_manifest jsonb;
  v_recipe jsonb;
  v_step jsonb;
  v_template jsonb;
  v_schema jsonb;
  v_port jsonb;
  v_revision text;
  v_catalog_digest text;
  v_bundle_digest text;
  v_catalog_id uuid;
  v_recipe_id uuid;
  v_schema_id uuid;
  v_existing private.planning_catalog_import_reviews%rowtype;
  v_schema_count integer;
  v_recipe_count integer;
  v_step_count integer := 0;
  v_template_count integer := 0;
  v_ordinal bigint;
begin
  if p_actor_id is null or p_workspace_id is null or p_bundle is null
    or coalesce(p_reason_code, '') !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_confirmation <> 'I_REVIEWED_AND_APPROVE_THIS_CATALOG'
    or jsonb_typeof(p_bundle) <> 'object'
    or not (p_bundle ?& array['schemaVersion','catalog','schemas','recipes','approval'])
    or p_bundle - array['schemaVersion','catalog','schemas','recipes','approval']::text[] <> '{}'::jsonb
    or p_bundle->>'schemaVersion' <> '1'
    or jsonb_typeof(p_bundle->'schemas') <> 'array'
    or jsonb_typeof(p_bundle->'recipes') <> 'array'
    or jsonb_array_length(p_bundle->'schemas') > 512
    or jsonb_array_length(p_bundle->'recipes') not between 1 and 128
    or jsonb_typeof(p_bundle->'approval') <> 'object'
    or p_bundle->'approval'->>'state' <> 'not_approved'
    or octet_length(convert_to(p_bundle::text, 'UTF8')) > 2097152 then
    raise exception 'PLANNING_CATALOG_IMPORT_INVALID' using errcode = 'P0001';
  end if;

  if not exists (
    select 1 from public.memberships m join public.workspaces w on w.id = m.workspace_id
     where m.workspace_id = p_workspace_id and m.user_id = p_actor_id
       and m.role = 'owner' and m.state = 'active' and w.state = 'active'
  ) then
    raise exception 'PLANNING_CATALOG_REVIEW_FORBIDDEN' using errcode = 'P0001';
  end if;

  v_catalog := p_bundle->'catalog';
  v_manifest := v_catalog->'manifest';
  v_revision := v_catalog->>'revision';
  v_catalog_digest := v_catalog->>'digest';
  if jsonb_typeof(v_catalog) <> 'object' or jsonb_typeof(v_manifest) <> 'object'
    or coalesce(v_revision, '') = '' or length(v_revision) > 128
    or coalesce(v_catalog_digest, '') !~ '^[0-9a-f]{64}$'
    or v_catalog->>'manifestSchemaVersion' <> '1'
    or v_manifest->>'revision' <> v_revision
    or jsonb_typeof(v_manifest->'recipes') <> 'array'
    or v_manifest->'recipes' <> (
      select coalesce(jsonb_agg(entry.value->'recipeBody' order by entry.ordinality), '[]'::jsonb)
        from jsonb_array_elements(p_bundle->'recipes') with ordinality as entry(value, ordinality)
    )
    or octet_length(convert_to(v_catalog->>'canonicalBody', 'UTF8')) not between 1 and 65536
    or (v_catalog->>'canonicalBody')::jsonb <> v_manifest
    or encode(extensions.digest(convert_to(v_catalog->>'canonicalBody', 'UTF8'), 'sha256'), 'hex') <> v_catalog_digest
    or coalesce(v_catalog->>'sizeBytes', '') !~ '^[0-9]+$'
    or (v_catalog->>'sizeBytes')::integer <> octet_length(convert_to(v_catalog->>'canonicalBody', 'UTF8')) then
    raise exception 'PLANNING_CATALOG_MANIFEST_INVALID' using errcode = 'P0001';
  end if;

  v_bundle_digest := encode(extensions.digest(convert_to(p_bundle::text, 'UTF8'), 'sha256'), 'hex');
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('noitra:planning-catalog:' || v_revision, 0));
  select * into v_existing from private.planning_catalog_import_reviews r
   where r.catalog_revision = v_revision for share;
  if found then
    if v_existing.catalog_digest <> v_catalog_digest or v_existing.bundle_digest <> v_bundle_digest then
      raise exception 'PLANNING_CATALOG_REVISION_CONFLICT' using errcode = 'P0001';
    end if;
    return jsonb_build_object('schemaVersion', 1, 'status', 'already_imported',
      'catalogRevision', v_revision, 'catalogRevisionId', v_existing.catalog_revision_id,
      'catalogDigest', v_catalog_digest, 'bundleDigest', v_bundle_digest,
      'reviewEventId', v_existing.import_review_id, 'activated', false);
  end if;
  if exists(select 1 from private.planning_catalog_revisions c where c.revision = v_revision) then
    raise exception 'PLANNING_CATALOG_REVISION_CONFLICT' using errcode = 'P0001';
  end if;

  v_schema_count := jsonb_array_length(p_bundle->'schemas');
  v_recipe_count := jsonb_array_length(p_bundle->'recipes');
  if (select count(distinct s.value->>'schemaRef') from jsonb_array_elements(p_bundle->'schemas') s(value)) <> v_schema_count
    or exists(select 1 from jsonb_array_elements(p_bundle->'schemas') s(value)
       where jsonb_typeof(s.value) <> 'object' or s.value->>'approvalState' <> 'not_approved'
         or coalesce(s.value->>'schemaRef','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
         or coalesce(s.value->>'revision','') = '' or length(s.value->>'revision') > 128
         or jsonb_typeof(s.value->'schemaBody') <> 'object'
         or coalesce(s.value->>'digest','') !~ '^[0-9a-f]{64}$'
         or coalesce(s.value->>'canonicalBody','') = ''
         or octet_length(convert_to(s.value->>'canonicalBody','UTF8')) > 32768
         or (s.value->>'canonicalBody')::jsonb <> s.value->'schemaBody'
         or encode(extensions.digest(convert_to(s.value->>'canonicalBody','UTF8'),'sha256'),'hex') <> s.value->>'digest'
         or coalesce(s.value->>'sizeBytes','') !~ '^[0-9]+$'
         or (s.value->>'sizeBytes')::integer <> octet_length(convert_to(s.value->>'canonicalBody','UTF8'))) then
    raise exception 'PLANNING_CATALOG_SCHEMA_INVALID' using errcode = 'P0001';
  end if;

  insert into private.planning_catalog_revisions(revision, digest, manifest_schema_version, manifest, canonical_body)
  values (v_revision, v_catalog_digest, 1, v_manifest, convert_to(v_catalog->>'canonicalBody', 'UTF8'))
  returning catalog_revision_id into v_catalog_id;

  for v_schema in select value from jsonb_array_elements(p_bundle->'schemas') loop
    insert into private.planning_schema_revisions(schema_ref, revision, digest, schema_body, canonical_body, approval_state)
    values (v_schema->>'schemaRef', v_schema->>'revision', v_schema->>'digest', v_schema->'schemaBody',
      convert_to(v_schema->>'canonicalBody', 'UTF8'), 'approved');
  end loop;

  for v_recipe, v_ordinal in
    select value, ordinality from jsonb_array_elements(p_bundle->'recipes') with ordinality
  loop
    if jsonb_typeof(v_recipe) <> 'object' or v_recipe->>'approvalState' <> 'not_approved'
      or v_recipe->>'recipeId' <> v_recipe->'recipeBody'->>'id'
      or v_recipe->>'revision' <> v_recipe->'recipeBody'->>'revision'
      or jsonb_typeof(v_recipe->'recipeBody') <> 'object'
      or coalesce(v_recipe->>'digest','') !~ '^[0-9a-f]{64}$'
      or coalesce(v_recipe->>'canonicalBody','') = ''
      or octet_length(convert_to(v_recipe->>'canonicalBody','UTF8')) > 65536
      or (v_recipe->>'canonicalBody')::jsonb <> v_recipe->'recipeBody'
      or encode(extensions.digest(convert_to(v_recipe->>'canonicalBody','UTF8'),'sha256'),'hex') <> v_recipe->>'digest'
      or coalesce(v_recipe->>'sizeBytes','') !~ '^[0-9]+$'
      or (v_recipe->>'sizeBytes')::integer <> octet_length(convert_to(v_recipe->>'canonicalBody','UTF8'))
      or jsonb_typeof(v_recipe->'steps') <> 'array'
      or jsonb_array_length(v_recipe->'steps') not between 1 and 16
      or jsonb_typeof(v_recipe->'templates') <> 'array'
      or jsonb_array_length(v_recipe->'templates') > 6 then
      raise exception 'PLANNING_CATALOG_RECIPE_INVALID' using errcode = 'P0001';
    end if;
    if (select coalesce(jsonb_agg(item.value->'stepBody' order by item.ordinality), '[]'::jsonb)
          from jsonb_array_elements(v_recipe->'steps') with ordinality as item(value, ordinality))
         <> v_recipe->'recipeBody'->'steps'
      or (select coalesce(jsonb_agg(item.value->'templateBody' order by item.ordinality), '[]'::jsonb)
          from jsonb_array_elements(v_recipe->'templates') with ordinality as item(value, ordinality))
         <> coalesce(v_recipe->'recipeBody'->'templates', '[]'::jsonb) then
      raise exception 'PLANNING_CATALOG_RECIPE_PROJECTION_MISMATCH' using errcode = 'P0001';
    end if;

    insert into private.planning_recipe_revisions(catalog_revision_id, recipe_id, revision, digest,
      approval_state, recipe_body, canonical_body)
    values (v_catalog_id, v_recipe->>'recipeId', v_recipe->>'revision', v_recipe->>'digest', 'approved',
      v_recipe->'recipeBody', convert_to(v_recipe->>'canonicalBody', 'UTF8'))
    returning recipe_revision_id into v_recipe_id;

    for v_step in select value from jsonb_array_elements(v_recipe->'steps') loop
      if jsonb_typeof(v_step) <> 'object' or v_step->>'stepRef' <> v_step->'stepBody'->>'id'
        or v_step->>'stepKind' <> v_step->'stepBody'->>'kind'
        or jsonb_typeof(v_step->'stepBody') <> 'object'
        or coalesce(v_step->>'stepDigest','') !~ '^[0-9a-f]{64}$'
        or coalesce(v_step->>'canonicalBody','') = ''
        or octet_length(convert_to(v_step->>'canonicalBody','UTF8')) > 16384
        or (v_step->>'canonicalBody')::jsonb <> v_step->'stepBody'
        or encode(extensions.digest(convert_to(v_step->>'canonicalBody','UTF8'),'sha256'),'hex') <> v_step->>'stepDigest'
        or v_step->'outputSchemaRefs' <> v_step->'stepBody'->'outputSchemaRefs'
        or jsonb_typeof(v_step->'outputPorts') <> 'array' then
        raise exception 'PLANNING_CATALOG_STEP_INVALID' using errcode = 'P0001';
      end if;
      if (select coalesce(jsonb_agg(mapping.body order by mapping.port), '[]'::jsonb)
            from (
              select distinct output.value->>'port' as port,
                jsonb_build_object('port', output.value->>'port', 'schemaRef', output.value->>'schemaRef') as body
                from jsonb_array_elements(coalesce(v_recipe->'recipeBody'->'templates', '[]'::jsonb)) template(value)
                cross join lateral jsonb_array_elements(template.value->'nodes') node(value)
                cross join lateral jsonb_array_elements(node.value->'outputs') output(value)
               where node.value->>'stepId' = v_step->>'stepRef'
            ) mapping) <> v_step->'outputPorts' then
        raise exception 'PLANNING_CATALOG_STEP_PORT_PROJECTION_MISMATCH' using errcode = 'P0001';
      end if;
      insert into private.planning_recipe_step_revisions(recipe_revision_id, step_ref, step_kind,
        schema_revision_id, step_digest, step_body, canonical_body)
      values (v_recipe_id, v_step->>'stepRef', v_step->>'stepKind', null,
        v_step->>'stepDigest', v_step->'stepBody', convert_to(v_step->>'canonicalBody', 'UTF8'));
      v_step_count := v_step_count + 1;

      for v_port in select value from jsonb_array_elements(v_step->'outputPorts') loop
        if jsonb_typeof(v_port) <> 'object'
          or not (v_step->'outputSchemaRefs' ? (v_port->>'schemaRef'))
          or not exists(select 1 from private.planning_schema_revisions s
            where s.schema_ref = v_port->>'schemaRef'
            and s.revision = (select declared_schema.value->>'revision'
              from jsonb_array_elements(p_bundle->'schemas') declared_schema(value)
             where declared_schema.value->>'schemaRef' = v_port->>'schemaRef')) then
          raise exception 'PLANNING_CATALOG_OUTPUT_SCHEMA_INVALID' using errcode = 'P0001';
        end if;
        select s.schema_revision_id into v_schema_id from private.planning_schema_revisions s
         where s.schema_ref = v_port->>'schemaRef'
           and s.revision = (select declared_schema.value->>'revision'
             from jsonb_array_elements(p_bundle->'schemas') declared_schema(value)
            where declared_schema.value->>'schemaRef' = v_port->>'schemaRef');
        insert into private.planning_recipe_step_output_schemas(recipe_revision_id, step_ref, port, schema_revision_id)
        values (v_recipe_id, v_step->>'stepRef', v_port->>'port', v_schema_id);
      end loop;
    end loop;

    for v_template in select value from jsonb_array_elements(v_recipe->'templates') loop
      if jsonb_typeof(v_template) <> 'object' or v_template->>'approvalState' <> 'not_approved'
        or v_template->>'templateId' <> v_template->'templateBody'->>'id'
        or v_template->>'revision' <> v_template->'templateBody'->>'revision'
        or jsonb_typeof(v_template->'templateBody') <> 'object'
        or coalesce(v_template->>'digest','') !~ '^[0-9a-f]{64}$'
        or coalesce(v_template->>'canonicalBody','') = ''
        or octet_length(convert_to(v_template->>'canonicalBody','UTF8')) > 65536
        or (v_template->>'canonicalBody')::jsonb <> v_template->'templateBody'
        or encode(extensions.digest(convert_to(v_template->>'canonicalBody','UTF8'),'sha256'),'hex') <> v_template->>'digest'
        or coalesce(v_template->>'sizeBytes','') !~ '^[0-9]+$'
        or (v_template->>'sizeBytes')::integer <> octet_length(convert_to(v_template->>'canonicalBody','UTF8')) then
        raise exception 'PLANNING_CATALOG_TEMPLATE_INVALID' using errcode = 'P0001';
      end if;
      insert into private.planning_template_revisions(catalog_revision_id, template_id, revision, digest,
        approval_state, template_body, canonical_body)
      values (v_catalog_id, v_template->>'templateId', v_template->>'revision', v_template->>'digest', 'approved',
        v_template->'templateBody', convert_to(v_template->>'canonicalBody', 'UTF8'));
      v_template_count := v_template_count + 1;
    end loop;
  end loop;

  insert into private.planning_catalog_import_reviews(catalog_revision_id, catalog_revision, catalog_digest,
    bundle_digest, actor_id, workspace_id, reason_code, imported_schema_count, imported_recipe_count,
    imported_step_count, imported_template_count)
  values (v_catalog_id, v_revision, v_catalog_digest, v_bundle_digest, p_actor_id, p_workspace_id,
    p_reason_code, v_schema_count, v_recipe_count, v_step_count, v_template_count)
  returning import_review_id into v_schema_id;

  return jsonb_build_object('schemaVersion', 1, 'status', 'imported', 'catalogRevision', v_revision,
    'catalogRevisionId', v_catalog_id, 'catalogDigest', v_catalog_digest, 'bundleDigest', v_bundle_digest,
    'reviewEventId', v_schema_id, 'schemaCount', v_schema_count, 'recipeCount', v_recipe_count,
    'stepCount', v_step_count, 'templateCount', v_template_count, 'activated', false);
end
$$;

revoke all on function private.import_reviewed_planning_catalog_v1(uuid, uuid, jsonb, text, text)
  from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_scanner, noitra_registry_publisher;
alter function private.import_reviewed_planning_catalog_v1(uuid, uuid, jsonb, text, text) owner to noitra_rpc_owner;
grant usage on schema private to noitra_rpc_owner, noitra_registry_operator;
grant select on public.workspaces, public.memberships to noitra_rpc_owner;
set local role noitra_rpc_owner;
grant execute on function private.import_reviewed_planning_catalog_v1(uuid, uuid, jsonb, text, text)
  to noitra_registry_operator;
reset role;

commit;
