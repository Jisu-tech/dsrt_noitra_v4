begin;

-- A planning step's outputs are schema-bound per port in
-- planning_recipe_step_output_schemas. The singular schema_revision_id on the
-- step row has no runtime consumer and cannot represent multi-output steps.
-- Keep it nullable for legacy rows; new imports should persist port mappings.
alter table private.planning_recipe_step_revisions
  alter column schema_revision_id drop not null;

comment on column private.planning_recipe_step_revisions.schema_revision_id is
  'Legacy optional schema reference. Runtime output schemas are bound per port in planning_recipe_step_output_schemas.';

commit;
