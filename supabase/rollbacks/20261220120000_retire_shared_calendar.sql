-- Targeted shared calendar retirement rollback.
-- Requires explicit approval. Not an automatic migration.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

do $$begin
  if current_setting('dadhealth.calendar_rollback_approved',true)
    is distinct from 'yes' then
    raise exception 'Calendar rollback requires explicit approval';
  end if;
end $$;

drop policy calendar_retired_insert on public.co_parenting_schedules;
drop policy calendar_retired_update on public.co_parenting_schedules;
drop policy calendar_retired_delete on public.co_parenting_schedules;
drop policy calendar_retired_insert on public.co_parenting_events;
drop policy calendar_retired_update on public.co_parenting_events;
drop policy calendar_retired_delete on public.co_parenting_events;

alter table public.co_parenting_events
  enable trigger notify_co_parent_event_on_insert;

create or replace function public.notification_inbox_retry_sources()
returns table(type text,record_id uuid,actor_user_id uuid,target_type text)
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
 if coalesce(auth.role(),'')<>'service_role' then raise exception 'Service role required' using errcode='42501'; end if;
 return query
 with sources as (
  select 'community_reply'::text kind,c.id record,c.user_id actor,null::text target,c.created_at at_time,
    c.post_id,recipient.owner,c.id::text source
  from public.comments c join public.posts p on p.id=c.post_id
  left join public.anonymous_post_owners a on a.post_id=p.id
  left join public.comments parent on parent.id=c.parent_id
  cross join lateral (select coalesce(p.user_id,a.user_id) owner union select parent.user_id) recipient
  union all
  select 'community_like',l.post_id,l.user_id,'post',l.created_at,l.post_id,coalesce(p.user_id,a.user_id),
    'post:'||l.post_id||':'||l.user_id
  from public.likes l join public.posts p on p.id=l.post_id left join public.anonymous_post_owners a on a.post_id=p.id
  union all
  select 'community_like',l.comment_id,l.user_id,'comment',l.created_at,c.post_id,c.user_id,
    'comment:'||l.comment_id||':'||l.user_id
  from public.comment_likes l join public.comments c on c.id=l.comment_id
  union all
  select 'co_parent_event_added',e.id,e.notification_actor_user_id,null::text,e.created_at,null::uuid,recipient.owner,e.id::text
  from public.co_parenting_events e join public.co_parenting_schedules s on s.id=e.schedule_id
  cross join lateral (select s.user_id owner union select s.co_parent_user_id) recipient
 ) select distinct x.kind,x.record,x.actor,x.target from sources x
 where x.at_time>=public.notification_inbox_started_at() and x.owner is not null
   and (x.actor is null or x.owner<>x.actor)
   and (x.post_id is null or not exists(select 1 from public.posts p join public.circles c on c.id=p.circle_id
     where p.id=x.post_id and c.visibility='private'
       and not exists(select 1 from public.user_circles m where m.circle_id=c.id and m.user_id=x.owner)))
   and not exists(select 1 from public.notification_inbox_events i where i.user_id=x.owner and i.type=x.kind and i.source_key=x.source)
 limit 100;
end $$;

commit;
