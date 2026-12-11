-- SEC-03 / BUG-08: Protect private milestone photographs.
-- Release only alongside compatible mobile and backend versions.
-- Preserve all existing storage objects and milestone records.

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

lock table public.milestones in share row exclusive mode;

do $validate$
begin
  if not exists (
    select 1
    from storage.buckets
    where id = 'milestone-photos'
  ) then
    raise exception 'Milestone photo bucket is missing';
  end if;

  -- Reject unexpected references rather than guessing their ownership.
  if exists (
    select 1
    from public.milestones m
    where m.photo_url is not null
      and m.photo_url <> (
        m.user_id::text || '/' || m.id::text || '.jpg'
      )
      and not (
        m.photo_url ~ '^https://[^/]+/storage/v1/object/public/milestone-photos/'
        and split_part(
          split_part(
            m.photo_url,
            '/storage/v1/object/public/milestone-photos/',
            2
          ),
          '?',
          1
        ) = m.user_id::text || '/' || m.id::text || '.jpg'
      )
  ) then
    raise exception 'Unexpected milestone photo reference';
  end if;

  -- Every referenced photograph must exist at its canonical path.
  if exists (
    select 1
    from public.milestones m
    where m.photo_url is not null
      and not exists (
        select 1
        from storage.objects o
        where o.bucket_id = 'milestone-photos'
          and o.name = (
            m.user_id::text || '/' || m.id::text || '.jpg'
          )
      )
  ) then
    raise exception 'Referenced milestone photo object is missing';
  end if;
end;
$validate$;

-- Persist durable object paths, never expiring signed URLs.
update public.milestones
set photo_url = user_id::text || '/' || id::text || '.jpg'
where photo_url is not null
  and photo_url <> user_id::text || '/' || id::text || '.jpg';

-- Existing owner-only storage policies remain unchanged.
update storage.buckets
set public = false
where id = 'milestone-photos'
  and public is distinct from false;

commit;
