// Opt-in. Schema-only local PostgreSQL 17 after membership_access, with no user rows.
// Never accept a connection URL. All changes including the two migrations roll back.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const container = 'dadhealth-weekly-full-schema';
const database = 'dadhealth_p05_rehearsal';
function docker(args, input) {
  const result = spawnSync('docker', args, { input, timeout: 60000, encoding: 'utf8' });
  assert.equal(result.status,0,result.stderr || result.error?.message);
  return result.stdout.trim();
}
function migration(name) {
  const sql = readFileSync(new URL('../supabase/migrations/'+name+'.sql', import.meta.url),'utf8');
  assert.match(sql,/^begin;\s*$/m);
  assert.match(sql,/commit;\s*$/);
  const body = sql.replace(/^begin;$/m,'').replace(/commit;\s*$/,'');
  assert.doesNotMatch(body,/^\s*(commit|rollback|end transaction)\s*;/im);
  return body;
}
function reports(name, dependencies = {}) {
  const exports = {};
  const source = readFileSync(new URL('../src/lib/reports/'+name+'.ts',import.meta.url),'utf8');
  vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{
    module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,
  }}).outputText,{exports,Date,Intl,require:key=>dependencies[key]});
  return exports;
}

test('inactive parity, owner gates, local Monday, report provenance, comparisons and recovery', () => {
  assert.equal(docker(['inspect',container,'--format','{{.HostConfig.NetworkMode}}']),'none');
  const args = ['exec','-i',container,'psql','-X','-Atq','-U','supabase_admin','-d',database,'-v','ON_ERROR_STOP=1'];
  const rows = docker(args,`
begin;
set local request.jwt.claim.role = 'service_role';
set local timezone = 'UTC';
set local plpgsql.check_asserts = on;
do $empty$ begin
  if current_database() <> 'dadhealth_p05_rehearsal' or exists(select from auth.users)
     or exists(select from public.user_profile) or exists(select from weekly_report_snapshots) then
    raise exception 'Expected empty isolated schema';
  end if;
end $empty$;
insert into membership_release default values;
insert into public.activity_score_config values(true,'2026-09-28') on conflict do nothing;
insert into public.dad_score_model_config(model_version,effective_week_start,manual_weight,mind_checkin_weight,checkin_weight,other_weight) values('60_40_10_30_v1','2026-10-19',60,40,10,30) on conflict do nothing;
insert into public.mind_score_model_config(model_version,effective_week_start,activity_target) values('mind_70_30_v2','2026-11-23',28) on conflict do nothing;
insert into public.body_bond_score_model_config values('body_bond_70_30_v3','2026-11-23') on conflict do nothing;
insert into daily_health_score_model_config(model_version) values ('daily_health_70_30_95_v4') on conflict do nothing;
insert into auth.users(id) values ('75000000-0000-4000-8000-000000000001'),('75000000-0000-4000-8000-000000000002');
insert into user_profile(user_id,timezone,created_at)
select id,'Europe/London','2025-01-01' from auth.users
on conflict (user_id) do update set timezone='Europe/London', created_at='2025-01-01';
do $fixture$
declare u uuid := '75000000-0000-4000-8000-000000000001'; day_key date;
begin
 for i in 0..6 loop
   day_key := date '2026-12-07'+i;
   insert into mood_logs(user_id,date,mood_value,energy_level,connection_level) values(u,day_key,1,1,1);
   insert into mind_reset_sessions(user_id,id,activity_date,active_seconds,completed_at)
   values(u,gen_random_uuid(),day_key,300,day_key+time '10:00');
   insert into workout_sessions(user_id,exercise_name,duration_minutes,calories,performed_at)
   select u,'Synthetic',30,100,day_key+make_interval(hours=>h) from generate_series(9,12) h;
   insert into bond_logs(user_id,activity_type,quality,created_at) values(u,'reading',5,day_key+time '13:00');
 end loop;
end $fixture$;
create temporary table old_score as select * from calculate_dad_score_rolling_active('75000000-0000-4000-8000-000000000001','2026-12-14');
create temporary table old_dashboard as select * from dad_score_view;
create temporary table old_history as select * from dad_score_history_view;
create temporary table saved as select capture_weekly_report_snapshot('75000000-0000-4000-8000-000000000001','2026-12-07') as item;

${migration('20261225100000_inactive_daily_scoring_v5')}
${migration('20261225110000_integrate_inactive_scoring_v5')}

-- Keep the real account calendar, substituting only the observation instant.
do $clock$
begin
 execute replace(pg_get_functiondef('public.scoring_current_date(uuid)'::regprocedure),
    'now()', 'coalesce(nullif(current_setting(''fixture.instant'',true),'''')::timestamptz,now())');
end $clock$;

do $verify$
declare
 u uuid := '75000000-0000-4000-8000-000000000001';
 other_id uuid := '75000000-0000-4000-8000-000000000002';
 activation date := date_trunc('week',current_date)::date + 21;
 wk date;
 delivery timestamptz;
 r jsonb;
 dash record;
begin
 assert (select effective_week_start is null from daily_health_v5_config);
 assert (select effective_week_start is null from daily_health_score_model_config);
 assert not exists ((table old_dashboard except table dad_score_view) union all
                    (table dad_score_view except table old_dashboard)), 'inactive dashboard';
 assert not exists ((table old_history except table dad_score_history_view) union all
                    (table dad_score_history_view except table old_history)), 'inactive history';
 assert (select mind_score=100 and body_score=100 and bond_score=100 from old_score);
 assert (select item#>>'{snapshot,totalScore,value}'='100' from saved);
 assert not has_function_privilege('authenticated','calculate_dad_score_period_v5(uuid,date,integer)','execute');
 assert not has_table_privilege('authenticated','daily_health_v5_config','update');
 begin
   update daily_health_v5_config set effective_week_start=activation+1;
   raise exception 'Tuesday accepted';
 exception when check_violation then null; end;
 update daily_health_v5_config set effective_week_start=activation+7;
 begin
   update daily_health_v5_config set effective_week_start=null;
   raise exception 'Cancellation accepted';
 exception when check_violation then null; end;
 update daily_health_v5_config set effective_week_start=activation;
 assert (select effective_week_start is null from daily_health_score_model_config);
 assert (select to_jsonb(x) from calculate_dad_score_rolling_active(u,'2026-12-14') x)
    = (select to_jsonb(x) from old_score x);
 assert capture_weekly_report_snapshot(u,'2026-12-07')=(select item from saved);
 assert (select payload from weekly_report_snapshots where user_id=u and reporting_week_start='2026-12-07')
   = (select item->'snapshot' from saved);
 perform set_config('fixture.instant','2026-12-14T10:00Z',true);
 assert (select total_score=100 and score_model_version='body_bond_70_30_v3'
   from dad_score_history_view where user_id=u and week_start='2026-12-07');
 insert into mood_logs(user_id,date,mood_value,energy_level,connection_level)
 select u,activation+i,1,1,1 from generate_series(-7,13) i;
 insert into mood_logs(user_id,date,mood_value) values(other_id,activation,1);
 update user_profile set timezone='America/Los_Angeles' where user_id=other_id;
 perform set_config('fixture.instant',((activation::timestamp at time zone 'Europe/London')-interval '1 second')::text,true);
 assert (select total_score=70 and score_model_version='body_bond_70_30_v3' from dad_score_view where user_id=u);
 for i in 0..13 loop
   perform set_config('fixture.instant',((activation+i)::timestamp at time zone 'Europe/London')::text,true);
   select * into strict dash from dad_score_view where user_id=u;
   assert dash.score_model_version='daily_health_70_30_95_v5' and dash.total_score=67 and dash.mind_score=66.5;
   assert dash.baseline_available=(i=13) and (dash.mind_week_change is null)=(i<13), 'rolling baseline';
   if i=0 then
     assert (select score_model_version='body_bond_70_30_v3' from dad_score_view where user_id=other_id);
     assert (select total_score=10 and score_model_version='daily_health_70_30_95_v5'
       from dad_score_history_view where user_id=u and week_start=activation), 'elapsed calendar';
   end if;
 end loop;
 perform set_config('fixture.instant',(activation+time '15:00')::text,true);
 assert (select total_score is null and weakest_pillar is null and recommended_action is null
     and mind_score=9.5 and body_score is null and bond_score is null from dad_score_view where user_id=other_id);
 for i in -1..1 loop
   wk := activation+7*i;
   delivery := weekly_report_release_at(wk);
   assert delivery at time zone 'Europe/London' = wk+6+time '18:00';
   assert build_weekly_report_candidate(u,wk,delivery-interval '1 second')->>'reason'='before_release';
   r := build_weekly_report_candidate(u,wk,delivery);
   assert r->>'state'='available',r::text;
   r := r->'snapshot';
   assert split_part(r#>>'{period,scoringModel}',':',1)=
     (case when i<0 then 'body_bond_70_30_v3' else 'daily_health_70_30_95_v5' end);
   assert (r#>>'{totalScore,value}')::integer=(case when i<0 then 70 else 67 end);
   if i=0 then
     assert r#>>'{comparison,reason}'='model_mismatch';
     assert (substr(r#>>'{period,scoringModel}',length('daily_health_70_30_95_v5:')+1)::jsonb
        ->'dailyHealth')=(select to_jsonb(c) from daily_health_v5_config c);
   elsif i=1 then
     assert r#>>'{comparison,state}'='available', (r->'comparison')::text;
     assert (r#>>'{pillars,mind,changePoints,value}')::numeric=0;
   end if;
   insert into weekly_report_snapshots(user_id,reporting_week_start,delivery_at,captured_at,payload)
     values(u,wk,delivery,delivery,r);
 end loop;
 foreach wk in array array[date '2027-03-22',date '2027-10-25'] loop
   delivery := weekly_report_release_at(wk);
   assert delivery=case when wk=date '2027-03-22' then timestamptz '2027-03-28 17:00Z'
     else timestamptz '2027-10-31 18:00Z' end;
   assert build_weekly_report_candidate(u,wk,delivery-interval '1 second')->>'reason'='before_release';
   assert build_weekly_report_candidate(u,wk,delivery)->>'state'='available';
 end loop;
 r := build_weekly_report_candidate(other_id,activation,weekly_report_release_at(activation))->'snapshot';
 assert r#>>'{pillars,body,score,state}'='missing' and r#>>'{totalScore,state}'='unavailable'
   and r#>>'{details,focus}' is null, r::text;
end $verify$;

-- Exercise the unchanged activation guard with a past effective date on a temporary table.
create temporary table elapsed (like daily_health_v5_config including all);
insert into elapsed(model_version,effective_week_start) values('daily_health_70_30_95_v5','2026-12-07');
create trigger guard_elapsed before update or delete on elapsed for each row
 execute function public.guard_daily_health_model_activation();
do $recovery$
begin
 begin
   update elapsed set effective_week_start=date_trunc('week',current_date)::date+28;
   raise exception 'Elapsed schedule changed';
 exception when check_violation then assert sqlerrm='Scoring activation is immutable'; end;
 begin
   delete from elapsed;
   raise exception 'Configuration deleted';
 exception when check_violation then assert sqlerrm='Scoring model cannot be deleted'; end;
end $recovery$;

set local request.jwt.claim.role = 'authenticated';
set local request.jwt.claim.sub = '75000000-0000-4000-8000-000000000001';
set local role authenticated;
do $client$
begin
 assert (select count(*)=1 from dad_score_view);
 assert (select score_model_version='daily_health_70_30_95_v5' from dad_score_view);
 assert (select count(*)=7 and bool_and(score_model_version='daily_health_70_30_95_v5')
   from get_daily_health_breakdown_v2());
 begin
   perform * from calculate_dad_score_rolling_active('75000000-0000-4000-8000-000000000002',current_date);
   raise exception 'Cross-account read accepted';
 exception when insufficient_privilege then null; end;
end $client$;
reset role;
set local request.jwt.claim.role = 'service_role';
set local request.jwt.claim.sub = '';

select payload from weekly_report_snapshots where payload#>>'{period,scoringModel}' like 'daily_health_70_30_95_v5:%'
 order by reporting_week_start;
select build_weekly_report_candidate('75000000-0000-4000-8000-000000000002',effective_week_start,
 weekly_report_release_at(effective_week_start))->'snapshot' from daily_health_v5_config;
rollback;`);
  assert.equal(docker(args,"select to_regclass('public.daily_health_v5_config') is null and not exists(select from auth.users);"),'t');
  const [first,second,partial] = rows.split(/\r?\n/).map(row=>JSON.parse(row));
  const {projectWeeklyReportV2} = reports('weekly-report',{'./weekly-report-calendar':reports('weekly-report-calendar')});
  assert.equal(projectWeeklyReportV2(first,'pro').report.comparison.reason,'model_mismatch');
  assert.equal(projectWeeklyReportV2(second,'pro',first).report.overallChange.value,0);
  const incomplete = projectWeeklyReportV2(partial,'pro').report;
  assert.equal(incomplete.totalScore.state,'unavailable');
  assert.equal(incomplete.pillars.body.score.state,'missing');
  assert.equal(incomplete.details.focus,null);
});
