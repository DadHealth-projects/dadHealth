import { readFileSync, readdirSync } from 'node:fs';
// Uses only the existing in-memory PostgreSQL fixture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fresh, as, A, B, read, MIG } from './fixtures/scoring/common.mjs';

test('membership rollout, owner isolation and worker access', async t => {
  const db = await fresh();
  t.after(() => db.close());
  const exec = sql => db.exec(sql);
  const scalar = async sql => Object.values((await db.query(sql)).rows[0])[0];
  await exec(`
    create table user_profile(user_id uuid primary key, manual_pro_grant boolean default false, goals jsonb);
    insert into user_profile(user_id) select id from auth.users;
    create table subscription_entitlements(user_id uuid, provider text,status text,current_period_end timestamptz,auto_renews boolean);
    create table streak_reconciliation_state(user_id uuid,evidence_from timestamptz);
    create table streak_access_evidence(id int,user_id uuid,source_key text,recorded_at timestamptz,grants_access boolean,expires_at timestamptz);
    insert into streak_reconciliation_state values ('${A}',now()-interval '3 days');
    insert into streak_access_evidence values (1,'${A}','manual',now()-interval '3 days',false,null);
    create function public.scoring_date_at(uuid,timestamptz) returns date language sql as $$ select $2::date $$;
    create function public.scoring_timezone_at(uuid,timestamptz) returns text language sql as $$ select 'UTC' $$;
    alter table user_profile add column is_pro boolean default false, add column stripe_customer_id text,
      add column stripe_subscription_id text, add column subscription_status text;
    grant update,select on user_profile to authenticated;
    create table user_circles(user_id uuid,circle_id uuid);
    insert into user_circles values ('${A}','${B}');
    alter table user_circles enable row level security;
    create table daily_tasks(user_id uuid,title text,date date,status text,unique(user_id,title,date));
    alter table daily_tasks enable row level security;
    create policy own_task on daily_tasks using (user_id=auth.uid());
    grant select,insert,update on daily_tasks to authenticated;
    create table journal_entries(user_id uuid);
    insert into journal_entries select id from auth.users;
    alter table journal_entries enable row level security;
    grant select,insert on journal_entries to authenticated,service_role,anon;
    create policy own on journal_entries using (user_id=auth.uid());
    create schema storage;
    grant usage on schema storage to authenticated;
    create table storage.objects(bucket_id text);
    insert into storage.objects values ('milestone-photos'),('avatars');
    alter table storage.objects enable row level security;
    grant select on storage.objects to authenticated;
    create policy fixture_read on storage.objects for select using (true);
    create table user_integrations(user_id uuid);
    insert into user_integrations values ('${A}');
    alter table user_integrations enable row level security;
    grant select,insert,delete on user_integrations to authenticated;
    create policy own on user_integrations using (user_id=auth.uid());
    create table circles(id int);
    insert into circles values (1);
    alter table circles enable row level security;
    grant select on circles to anon,authenticated,service_role;
    create policy public_read on circles for select using (true);
    create view dashboard_view with (security_invoker=true) as select * from journal_entries;
    grant select on dashboard_view to authenticated;
    create function complete_mind_reset(uuid default null,timestamptz default null,integer default null) returns int language plpgsql security definer set search_path=pg_catalog,public
      as $$ declare n int; begin select count(*) into n from journal_entries where user_id=auth.uid(); return n; end $$;
    create function get_trending_circle_posts() returns int language sql stable security invoker
      set search_path=pg_catalog,public as $$ select count(*)::int from circles $$;
    revoke execute on function complete_mind_reset(uuid,timestamptz,integer) from public;
    grant execute on function complete_mind_reset(uuid,timestamptz,integer) to authenticated,service_role;
  `);
  await exec(read('20261017090000_manual_pro_grant_foundation.sql'));
  await exec('create trigger protect_user_profile_subscription_fields before insert or update on user_profile for each row execute function protect_user_profile_subscription_fields()');
  const circles=read('20261012130000_community_circle_posts.sql');
  await exec(circles.slice(circles.indexOf('create or replace function public.is_circle_member'),circles.indexOf('create or replace function public.can_read_community_post')));
  await exec(`create policy member_circle on circles for select using (public.is_circle_member('${B}'))`);
  const original = read('20261017100000_pro_saved_content_access.sql');
  await exec(original.slice(original.indexOf('create or replace function public.user_has_pro_access'),original.indexOf('alter table public.workouts enable')));
  await exec(read('20261117120000_persistent_mind_plan.sql'));
  await exec(read('20261130150000_automatic_mind_plan_activation.sql'));
  const tasks = read('20261126120000_security_least_privilege.sql');
  await exec(tasks.slice(tasks.indexOf('create or replace function public.complete_task'),tasks.indexOf('create or replace function public.handle_daily_checkin')));

  const access = () => scalar('select current_member_feature_access()');
  const owner = () => as(db,'authenticated',A);
  const root = () => as(db,'postgres');
  const count = () => scalar('select count(*)::int from journal_entries');
  const denied = sql => assert.rejects(exec(sql), {code:'42501'});

  const metadata=async()=> (await db.query(`
    select oid,oid::regprocedure::text as signature,proowner,proacl,proconfig,prosecdef,provolatile,prorettype
    from pg_proc where pronamespace='public'::regnamespace and proname in
      ('complete_task','complete_mind_reset','get_trending_circle_posts','is_circle_member','mind_plan_operation')
    order by oid`)).rows;
  const before=await metadata();
  async function legacy() {
    assert.deepEqual(await metadata(),before);
    await owner();
    assert.equal(await scalar(`select is_circle_member('${B}')`),true);
    assert.equal(await scalar('select count(*)::int from dashboard_view'),1);
    assert.equal(await scalar('select complete_mind_reset()'),1);
    await as(db,'anon');
    assert.equal(await scalar('select get_trending_circle_posts()'),1);
    await denied('select complete_mind_reset()');
    await as(db,'service_role');
    assert.equal(await count(),2);
    await root();
  }
  await legacy();
  await exec(read('20261224100000_membership_access.sql'));
  await legacy();
  await t.test('legacy access, view settings and original grants survive staging', async () => {
    assert.equal(await scalar("select 'security_invoker=true'=any(reloptions) from pg_class where oid='dashboard_view'::regclass"),true);
    await as(db,'anon');
    assert.equal(await scalar('select get_trending_circle_posts()'),1);
    await denied('select complete_mind_reset()');
    await owner();
    assert.equal(await count(),1);
    assert.equal(await scalar('select complete_mind_reset()'),1);
  });
  await root();
  await exec('update membership_release set required=true');
  await t.test('guest, nonmember and arbitrary owner calls denied', async () => {
    await as(db,'anon');
    assert.equal(await scalar('select count(*)::int from circles'),0);
    await denied('select get_trending_circle_posts()');
    await owner();
    assert.equal(await access(),false);
    assert.equal(await count(),0);
    assert.equal(await scalar('select count(*)::int from dashboard_view'),0);
    await denied(`insert into journal_entries values ('${A}')`);
    await denied('select complete_mind_reset()');
    await denied(`select complete_task('${A}','walk')`);
    await denied(`select member_feature_access('${B}')`);
    assert.equal(await scalar(`select is_circle_member('${B}')`),false);
    await denied(`update user_profile set manual_pro_grant=true where user_id='${A}'`);
    await denied(`insert into subscription_entitlements values ('${A}','stripe','active',now(),true)`);
    await denied(`select user_has_pro_access('${B}')`);
    await denied('update membership_release set required=false');
    await denied(`insert into employer_memberships values ('${A}','${B}',now(),now()+interval '1 day')`);
  });
  await t.test('expired users can disconnect, but cannot reconnect or read milestone photos',async()=>{
    await owner();
    assert.equal(await scalar('select bucket_id from storage.objects'),'avatars');
    assert.equal(await scalar('select count(*)::int from user_integrations'),1);
    await exec('delete from user_integrations');
    assert.equal(await scalar('select count(*)::int from user_integrations'),0);
    await denied(`insert into user_integrations values ('${A}')`);
  });
  for (const [status,days,renews,expected] of [
    ['trialing',7,true,true],['active',1,true,true],['active',1,false,true],
    ['grace_period',1,false,true],['active',-1,true,false],['past_due',1,false,false],
    ['expired',-1,false,false],['unknown',1,true,false],
  ]) await t.test(`${status} days=${days} renews=${renews}`, async () => {
    await root();
    await exec(`delete from subscription_entitlements;
      insert into subscription_entitlements values ('${A}','apple','${status}',now()+interval '${days} day',${renews})`);
    await owner();
    assert.equal(await access(),expected);
    assert.equal(await count(),Number(expected));
    if (expected) {
      assert.equal(await scalar('select complete_mind_reset()'),1);
      assert.equal(await scalar('select get_trending_circle_posts()'),1);
      await exec(`select complete_task('${A}','walk')`);
      await denied(`select complete_task('${B}','walk')`);
      await denied(`insert into journal_entries values ('${B}')`);
    } else await denied('select complete_mind_reset()');
  });
  await t.test('independent grants, employer departure and multiple providers',async () => {
    await root();
    await exec(`update user_profile set manual_pro_grant=true where user_id='${A}'`);
    await owner();
    assert.equal(await access(),true);
    await root();
    await exec(`update user_profile set manual_pro_grant=false; delete from mind_plans;
      insert into employer_memberships values ('${A}','${B}',now()-interval '2 days',now()+interval '1 day')`);
    await owner();
    assert.equal(await access(),true);
    await as(db,'authenticated',B);
    assert.equal(await access(),false);
    await root();
    assert.equal(await scalar(`select count(*)::int from mind_plans where user_id='${A}'`),1);
    assert.equal(await scalar(`select streak_access_at('${A}',now())`),true);
    await exec(`update employer_memberships set valid_until=now()-interval '1 day'`);
    assert.equal(await scalar(`select streak_access_at('${A}',now())`),false);
    assert.equal(await scalar(`select streak_access_at('${A}',now()-interval '36 hours')`),true);
    await owner();
    assert.equal(await access(),false);
    await root();
    await exec(`insert into subscription_entitlements values
      ('${A}','apple','expired',now()-interval '1 day',false),
      ('${A}','stripe','active',now()+interval '1 day',true)`);
    await owner();
    assert.equal(await access(),true);
    assert.equal(await scalar('select count(*)::int from dashboard_view'),1);
  });
  await t.test('future sponsorship activates on time, existing Mind Plan start works and personal access survives',async()=>{
    await root();
    // now() is fixed until commit. The trigger sees a future start.
    await exec(`begin;
      insert into employer_memberships values ('${B}','${A}',now()+interval '1 microsecond',now()+interval '1 day')`);
    assert.equal(await scalar(`select user_has_pro_access('${B}')`),false);
    await exec('commit');
    await as(db,'authenticated',B);
    assert.equal(await access(),true);
    await as(db,'service_role');
    const plan=op=>scalar(`select mind_plan_operation('${B}','${op}')->>'state'`);
    assert.equal(await plan('read'),'not_started');
    assert.equal(await plan('start'),'available');
    assert.equal(await plan('read'),'available');
    await root();
    await exec(`insert into subscription_entitlements values ('${B}','google','active',now()+interval '3 days',true);
      update employer_memberships set valid_until=now() where user_id='${B}'`);
    await as(db,'authenticated',B);
    assert.equal(await access(),true);
    await root();
    await exec(`update subscription_entitlements set status='expired' where user_id='${B}'`);
  });
  await t.test('service worker and rollback retain historical data',async () => {
    await as(db,'service_role');
    assert.equal(await count(),2);
    assert.equal(await scalar('select get_trending_circle_posts()'),1);
    assert.equal(await scalar(`select member_feature_access('${B}')`),false);
    await root();
    await exec(read('../rollbacks/20261224100000_membership_access.sql'));
    await legacy();
    await as(db,'authenticated',B);
    assert.equal(await count(),1);
    await root();
    await exec('delete from membership_release');
    await owner();
    await assert.rejects(access(),{code:'P0002'});
    await root();
    await exec(`delete from auth.users where id='${B}'`);
    assert.equal(await scalar(`select count(*)::int from employer_memberships where user_id='${B}'`),0);
    assert.equal(await scalar(`select count(*)::int from employer_memberships where user_id='${A}'`),1);
  });
});

// Catalogue and compilation check on minimal relations, not a full application schema.
// Exercise the migration against the actual source signatures, including defaults
// and return types. Client grants below are deliberately synthetic.
test('guard insertion preserves the catalogue of the reviewed source RPCs', async t=>{
  const db=await fresh();
  t.after(()=>db.close());
  const migration=read('20261224100000_membership_access.sql');
  const signatures=[...migration.matchAll(/\('([a-z_0-9]+\([^']*\))','(?:sql|plpgsql)'/g)].map(m=>m[1]);
  assert.equal(signatures.length,40);
  const sources=[readFileSync(MIG+'../schema.sql','utf8'),...readdirSync(MIG)
    .filter(f=>/^\d+.*\.sql$/.test(f) && f<'20261224100000').sort().map(read)].join('\n');
  await db.exec(`
    create table user_profile(user_id uuid,manual_pro_grant boolean,avatar_url text);
    create table subscription_entitlements(user_id uuid,status text,current_period_end timestamptz);
    create table streak_reconciliation_state(user_id uuid,evidence_from timestamptz);
    create table streak_access_evidence(user_id uuid,recorded_at timestamptz,id bigint,source_key text,grants_access boolean,expires_at timestamptz);
    create table circles(id uuid,name text,visibility text);
    create table user_circles(circle_id uuid,user_id uuid);
    create table likes(id uuid,post_id uuid);
    create table comments(id uuid,post_id uuid,user_id uuid,anonymous boolean,official_author boolean,removed_at timestamptz);
    create table free_weekly_recipe_assignments(recipe_id uuid,week_start date);
    create table daily_health_score_model_config(effective_week_start date,model_version text);
    create function public.community_author_visible(text,uuid) returns boolean language sql as $$select true$$;
    create function public.scoring_current_date(uuid) returns date language sql as $$select current_date$$;
    create function public.user_has_pro_access(p_user_id uuid) returns boolean language sql as $$select false$$;
    create table public.recipes(id uuid,cook_together boolean);
    create table public.present_dad_sessions(id uuid);
    create table public.user_integrations(id uuid);
    create table public.posts(id uuid,user_id uuid,circle_id uuid,content text,tag text,anonymous boolean,
      author_initials text,author_name text,created_at timestamptz,official_author boolean,removed_at timestamptz);
    create table public.weight_logs(id uuid);
    create function public.activate_pro_mind_plan() returns trigger language plpgsql as $$begin return new; end$$;
  `);
  const first=['is_circle_member','can_read_community_post','can_read_community_comment','can_access_cook_together_recipe'];
  const order=sig=>first.indexOf(sig.split('(')[0])+1 || 10;
  for (const sig of signatures.sort((a,b)=>order(a)-order(b))) {
    const name=sig.split('(')[0];
    const pattern=new RegExp('create (?:or replace )?function (?:public\\.)?'+name+'\\s*\\([^]*?\\bas\\s+(\\$\\w*\\$)[^]*?\\1\\s*;','ig');
    const definition=[...sources.matchAll(pattern)].at(-1)?.[0];
    assert.ok(definition,name);
    await db.exec(definition);
    await db.exec('revoke execute on function public.'+sig+' from public; grant execute on function public.'+sig+' to authenticated');
  }
  // Use the real view SELECTs. Only the dependencies outside this permission
  // test are stubs. This verifies projected column types, not score values.
  await db.exec(`
    alter table user_profile add column created_at timestamptz;
    alter table present_dad_sessions add column user_id uuid, add column status text, add column completed_at timestamptz;
    create table mood_logs(user_id uuid,date date,mood_value int);
    create table sleep_logs(user_id uuid,date date,hours numeric);
    create table user_streaks(user_id uuid,streak_count int);
    create table workout_sessions(user_id uuid,performed_at timestamptz);
    create table activity_logs(user_id uuid,activity_date date,pillar text,activity_type text);
    create table journal_entries(user_id uuid,created_at timestamptz);
    create table bond_logs(user_id uuid,created_at timestamptz);
    create table activity_score_config(effective_week_start date);
    create table mind_score_model_config(like daily_health_score_model_config);
    create table body_bond_score_model_config(like daily_health_score_model_config);
    create table dad_score_model_config(like daily_health_score_model_config);
    create function scoring_date_at_owned(uuid,timestamptz) returns date language sql as $$select current_date$$;
    create function scoring_display_boundary(uuid,date) returns timestamptz language sql as $$select $2::timestamptz$$;
    create function daily_health_scoring_v4_applies(date) returns boolean language sql as $$select false$$;
    create function calculate_manual_activity_period(uuid,date,date) returns table(mind_manual_points numeric,
      body_manual_points numeric,bond_manual_points numeric) language sql as $$select 1,2,3$$;
    create type fixture_scores as (mind_score numeric,body_score numeric,bond_score numeric,
      mind_has_data boolean,body_has_data boolean,bond_has_data boolean);
    create function calculate_dad_score_period_pre_v4(uuid,date,date,timestamptz,timestamptz)
      returns setof fixture_scores language sql as $$select 1,2,3,true,true,true$$;
    create function calculate_dad_score_period_v4(uuid,date,date)
      returns setof fixture_scores language sql as $$select 1,2,3,true,true,true$$;
  `);
  for(const name of ['dashboard_view','dad_score_view','dad_score_history_view','dad_manual_activity_history_view']){
    const start=sources.lastIndexOf('create or replace view '+(name==='dashboard_view'?'':'public.')+name);
    assert.ok(start>=0,name);
    await db.exec(sources.slice(start,sources.indexOf(';',start)+1));
    await db.exec('grant select on '+name+' to authenticated');
  }
  const views=async()=> (await db.query(`
    select c.oid,c.relname,c.reloptions,c.relowner,c.relacl,a.attname,a.attnum,a.atttypid,a.atttypmod
    from pg_class c join pg_attribute a on a.attrelid=c.oid
    where c.relnamespace='public'::regnamespace and c.relkind='v' and a.attnum>0 order by c.oid,a.attnum`)).rows;
  const originalViews=await views();
  assert.equal(new Set(originalViews.map(r=>r.relname)).size,4);
  const catalog=async()=> (await db.query(`
    select oid,oid::regprocedure::text as signature,pg_get_function_arguments(oid) as args,
      pg_get_function_result(oid) as result,proowner,proacl,proconfig,prosecdef,provolatile,prolang
    from pg_proc where pronamespace='public'::regnamespace and proname<>'activate_pro_mind_plan'
    and proname=any($1::text[]) order by oid`,[signatures.map(s=>s.split('(')[0])])).rows;
  const before=await catalog();
  assert.equal(before.length,signatures.length);
  await db.exec(migration);
  assert.deepEqual(await catalog(),before);
  assert.deepEqual(await views(),originalViews);
  assert.equal((await db.query(`select count(*)::int as n from pg_proc where oid=any($1::oid[])
    and prosrc like '%member_feature_access()%'`,[before.map(r=>r.oid)])).rows[0].n,signatures.length);
  await db.exec("update membership_release set required=true");
  await as(db,'authenticated',A);
  const predicates=['is_circle_member','can_read_community_post','can_read_community_comment','can_access_cook_together_recipe','can_save_recipe'];
  for(const sig of signatures){
    const [name,args]=sig.slice(0,-1).split('(');
    const params=args ? args.split(',').map(type=>'null::'+type).join(',') : '';
    const call='select * from public.'+name+'('+params+')';
    if(predicates.includes(name)) assert.equal(Object.values((await db.query(call)).rows[0])[0],false,name);
    else await assert.rejects(db.query(call),{code:'42501',message:'Membership required'},name);
  }
  await as(db,'postgres');
  await db.exec(read('../rollbacks/20261224100000_membership_access.sql'));
  assert.deepEqual(await catalog(),before);
  assert.deepEqual(await views(),originalViews);
});
