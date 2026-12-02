begin;

-- Preserve existing staging rows until the dual-project
-- orchestration and finalization contracts are installed.

alter table public.account_export_analytics_events
  add column project_id text;

alter table public.account_export_analytics_events
  add constraint account_export_analytics_events_project_check
  check (project_id in ('145008', '162656'));

-- Existing rows have no reliable project provenance.
-- Do not guess their source or silently relabel them.

do $$
begin
  if exists (
    select 1 from public.account_export_analytics_events
  ) then
    raise exception
      'Existing analytics staging requires reconciliation';
  end if;
end $$;

alter table public.account_export_analytics_events
  alter column project_id set not null;

alter table public.account_export_analytics_events
  drop constraint account_export_analytics_events_pkey;

alter table public.account_export_analytics_events
  add primary key (operation_id, project_id, id);



-- Do not silently upgrade historical unhanded-off checkpoints.
do $$
begin
  if exists (
    select 1 from public.account_export_analytics s
    join public.account_privacy_operations o
      on o.id=s.operation_id
    where o.handoff_at is null
  ) then
    raise exception 'Existing analytics exports require reconciliation';
  end if;
end $$;


create or replace function public.begin_account_export_analytics(p_id uuid,p_lease uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare o public.account_privacy_operations; s public.account_export_analytics; captured text;
begin
 o:=public.lock_account_export_analytics(p_id,p_lease);
 -- Previously handed-off email/download bytes are immutable, including legacy copies.
 if o.handoff_at is not null then return jsonb_build_object('ready',true); end if;
 select payload->>'generatedAt' into captured from public.account_export_artifacts where operation_id=p_id;
 insert into public.account_export_analytics(operation_id,state) values(p_id,jsonb_build_object('phase','profiles','project','162656','cutoff',captured,'startedAt',clock_timestamp())) on conflict do nothing;
 select * into s from public.account_export_analytics where operation_id=p_id;
 return jsonb_build_object('owner',o.user_id,'ready',s.ready,'revision',s.revision,'state',s.state);
end $$;

create or replace function public.save_account_export_analytics(p_id uuid,p_lease uuid,p_revision integer,p_state jsonb,p_records jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare o public.account_privacy_operations;
    s public.account_export_analytics;
    r jsonb;
    project text;
begin
 o:=public.lock_account_export_analytics(p_id,p_lease);
 if o.handoff_at is not null then raise exception 'Immutable export'; end if;
 select * into strict s from public.account_export_analytics where operation_id=p_id for update;
 if s.ready or s.revision<>p_revision then raise exception 'Revision conflict' using errcode='40001'; end if;
 if p_state->>'cutoff' is distinct from s.state->>'cutoff' or p_state->>'startedAt' is distinct from s.state->>'startedAt'
 or coalesce((p_state->>'rebuilds')::integer,0)<>coalesce((s.state->>'rebuilds')::integer,0)
 or p_state->>'phase' is null or p_state->>'phase' not in ('profiles','events','verify','verify_profiles','complete') or jsonb_typeof(p_state->'aliases') is distinct from 'array'
 or jsonb_typeof(p_records) is distinct from 'array' or jsonb_array_length(p_records)>100 then raise exception 'Invalid page'; end if;
 project := p_state->>'project';

  if project is null or project not in ('145008','162656')
    or project is distinct from s.state->>'project'
    or p_state->'completedLegacy' is distinct from s.state->'completedLegacy'
  then
    raise exception 'Invalid project checkpoint';
  end if;

  -- A legacy alias must not be another Dad Health owner's Auth UUID.
 if not (p_state->'aliases' ? o.user_id::text) or exists(
 select 1 from jsonb_array_elements_text(p_state->'aliases') a(id) join auth.users u on u.id::text=lower(a.id) where u.id<>o.user_id
 ) or exists(select 1 from jsonb_array_elements_text(p_state->'aliases') a(id) join public.account_deletion_tombstones t on t.user_id::text=lower(a.id) where t.user_id<>o.user_id) then raise exception 'Ambiguous analytics identity' using errcode='42501'; end if;
 for r in select value from jsonb_array_elements(p_records) loop
  if jsonb_typeof(r) is distinct from 'object'
   or r->>'distinctId' is null
   or r->>'timestamp' is null
   or r->>'id' is null
   or r->>'event' is null or not (p_state->'aliases' ? (r->>'distinctId')) or (r->>'timestamp')::timestamptz>(s.state->>'cutoff')::timestamptz then raise exception 'Invalid event'; end if;
  if exists(select 1 from public.account_export_analytics_events where operation_id=p_id and project_id=project and id=(r->>'id')::uuid and payload<>r) then raise exception 'Conflicting event'; end if;
  insert into public.account_export_analytics_events
      (operation_id,project_id,id,payload)
      values(p_id,project,(r->>'id')::uuid,r) on conflict do nothing;
 end loop;
 update public.account_export_analytics set state=p_state,revision=revision+1 where operation_id=p_id;
 return jsonb_build_object('revision',p_revision+1);
end $$;

create or replace function public.restart_account_export_analytics(p_id uuid,p_lease uuid,p_revision integer) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare o public.account_privacy_operations; s public.account_export_analytics; next_state jsonb;
begin
 o:=public.lock_account_export_analytics(p_id,p_lease);
 select * into strict s from public.account_export_analytics where operation_id=p_id for update;
 if o.handoff_at is not null or s.ready then raise exception 'Immutable export'; end if;
 if s.revision<>p_revision then raise exception 'Revision conflict' using errcode='40001'; end if;
 if coalesce((s.state->>'rebuilds')::integer,0)>=2 then raise exception 'Remote export changed repeatedly' using errcode='55000'; end if;
 next_state:=jsonb_build_object('phase','profiles','project',s.state->>'project','cutoff',s.state->>'cutoff','startedAt',s.state->>'startedAt',
   'rebuilds',coalesce((s.state->>'rebuilds')::integer,0)+1);
 if s.state ? 'completedLegacy' then
    next_state := next_state ||
      jsonb_build_object('completedLegacy',s.state->'completedLegacy');
  end if;

  delete from public.account_export_analytics_events
  where operation_id=p_id and project_id=s.state->>'project';
 update public.account_export_analytics set state=next_state,revision=revision+1 where operation_id=p_id;
 return jsonb_build_object('revision',p_revision+1,'state',next_state);
end $$;


create function public.advance_account_export_analytics_project(
  p_id uuid,p_lease uuid,p_revision integer
) returns jsonb
language plpgsql security definer
set search_path=pg_catalog,public as $$
declare
  o public.account_privacy_operations;
  s public.account_export_analytics;
  next_state jsonb;
begin
  o:=public.lock_account_export_analytics(p_id,p_lease);

  select * into strict s
  from public.account_export_analytics
  where operation_id=p_id for update;

  if o.handoff_at is not null or s.ready
    or s.revision<>p_revision
    or s.state->>'project' is distinct from '162656'
    or s.state->>'phase' is distinct from 'complete'
    or s.state->>'hash' is null
    or s.state->>'hash' is distinct from s.state->>'verifyHash'
    or s.state->>'count' is null
    or s.state->>'count' is distinct from s.state->>'verifyCount'
    or (s.state->>'count')::bigint <> (
      select count(*) from public.account_export_analytics_events
      where operation_id=p_id and project_id='162656'
    )
  then
    raise exception 'Incomplete legacy export';
  end if;

  next_state:=jsonb_build_object(
    'phase','profiles',
    'project','145008',
    'cutoff',s.state->>'cutoff',
    'startedAt',s.state->>'startedAt',
    'rebuilds',0,
    'completedLegacy',jsonb_build_object(
      'count',s.state->'count',
      'profiles',coalesce(s.state->'profiles','[]'::jsonb),
      'aliases',s.state->'aliases'
    )
  );

  update public.account_export_analytics
  set state=next_state,revision=revision+1
  where operation_id=p_id;

  return jsonb_build_object(
    'revision',p_revision+1,'state',next_state
  );
end $$;

revoke all on function
  public.advance_account_export_analytics_project(uuid,uuid,integer)
from public,anon,authenticated;

grant execute on function
  public.advance_account_export_analytics_project(uuid,uuid,integer)
to service_role;


create or replace function public.finish_account_export_analytics(p_id uuid,p_lease uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
declare o public.account_privacy_operations; s public.account_export_analytics; merged jsonb; local_events jsonb;
begin
 o:=public.lock_account_export_analytics(p_id,p_lease);
 select * into strict s from public.account_export_analytics where operation_id=p_id for update;
 if s.ready then return true; end if;
 if o.handoff_at is not null
  or s.state->>'project' is distinct from '145008'
  or s.state->>'phase' is distinct from 'complete'
  or s.state->>'hash' is null
  or s.state->>'count' is null
  or s.state#>>'{completedLegacy,count}' is null
  or (s.state#>>'{completedLegacy,count}')::bigint <> (
    select count(*) from public.account_export_analytics_events
    where operation_id=p_id and project_id='162656'
  ) or s.state->>'hash' is distinct from s.state->>'verifyHash'
 or s.state->>'count' is distinct from s.state->>'verifyCount'
 or (s.state->>'count')::bigint<>(select count(*) from public.account_export_analytics_events where operation_id=p_id and project_id='145008') then raise exception 'Incomplete export'; end if;
 -- Revalidate both projects before releasing the combined export.
 if jsonb_typeof(s.state->'aliases') is distinct from 'array'
   or jsonb_typeof(s.state#>'{completedLegacy,aliases}') is distinct from 'array'
   or not (s.state->'aliases' ? o.user_id::text)
   or not (s.state#>'{completedLegacy,aliases}' ? o.user_id::text)
 then
   raise exception 'Invalid final analytics identity';
 end if;

 if exists (
   select 1
   from jsonb_array_elements_text(
     (s.state->'aliases') ||
     (s.state#>'{completedLegacy,aliases}')
   ) a(id)
   join auth.users u on u.id::text=lower(a.id)
   where u.id<>o.user_id
 ) or exists (
   select 1
   from jsonb_array_elements_text(
     (s.state->'aliases') ||
     (s.state#>'{completedLegacy,aliases}')
   ) a(id)
   join public.account_deletion_tombstones t
     on t.user_id::text=lower(a.id)
   where t.user_id<>o.user_id
 ) then
   raise exception 'Ambiguous final analytics identity'
     using errcode='42501';
 end if;

 select coalesce(payload#>'{sections,optionalAnalytics}','[]') into local_events from public.account_export_artifacts where operation_id=p_id;
 -- Local captures have no recorded provider project provenance.
 -- Preserve them separately without guessing or dropping records.
 select coalesce(jsonb_agg(value order by value->>'projectId',value->>'id'),'[]')
 into merged from (
   select e.payload||jsonb_build_object(
     'source','posthog','projectId',e.project_id
   ) as value
   from public.account_export_analytics_events e
   where e.operation_id=p_id
   union all
   select l||jsonb_build_object('source','local')
   from jsonb_array_elements(local_events) l
 ) combined;
 update public.account_export_artifacts set payload=jsonb_set(jsonb_set(jsonb_set(payload,
 '{sections,optionalAnalytics}',merged),'{sections,posthogProfiles}',jsonb_build_object(
      '145008',coalesce(s.state->'profiles','[]'::jsonb),
      '162656',coalesce(s.state#>'{completedLegacy,profiles}','[]'::jsonb)
    )),
 '{sections,analyticsExportCoverage}',jsonb_build_object('projects',jsonb_build_array('145008','162656'),'localCapturedAt',s.state->>'cutoff',
 'remoteReadStartedAt',s.state->>'startedAt','remoteReadCompletedAt',clock_timestamp(),
 'scope','Retained events at or before the local capture time, linked by the account UUID and verified provider aliases. Two matching reads; later provider ingestion is not part of this capture.',
 'profiles','Provider profiles at collection time. No email-based ownership guesses.','remoteEventCount',
      (s.state->>'count')::bigint +
      (s.state#>>'{completedLegacy,count}')::bigint,
    'projectEventCounts',jsonb_build_object(
      '145008',s.state->'count',
      '162656',s.state#>'{completedLegacy,count}'
    ))) where operation_id=p_id;
 update public.account_export_analytics set ready=true where operation_id=p_id;
 -- No duplicate private provider dataset retained after finalization.
 delete from public.account_export_analytics_events where operation_id=p_id;
 update public.account_export_analytics set state=jsonb_build_object('phase','complete') where operation_id=p_id;
 return true;
end $$;

commit;
