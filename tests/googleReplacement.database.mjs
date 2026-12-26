// Run only against an explicitly selected disposable offline PostgreSQL container.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

const container = process.argv[2];
const db = 'google_replacement_' + Date.now();
const args = ['exec','-i',container,'psql','-X','-v','ON_ERROR_STOP=1','-U','postgres','-At'];
const sql = (input, database=db) => execFileSync('docker',[...args,'-d',database],{input,encoding:'utf8',stdio:'pipe'}).trim();
function parallel(input) {
  return new Promise((resolve,reject)=>{
    const child=spawn('docker',[...args,'-d',db]);
    let errors='';
    child.stderr.on('data',b=>errors+=b);
    child.on('close',code=>code?reject(Error(errors)):resolve());
    child.stdin.end(input);
  });
}
const read=path=>readFileSync(path,'utf8').replaceAll('\r','');
const migration='20261226170603_google_subscription_replacement.sql';
const forward='supabase/migrations/'+migration;
const fn=(path,name)=>{
  const source=read('supabase/migrations/'+path);
  const start=source.search(new RegExp('create (or replace )?function public\\.'+name+'\\('));
  assert.ok(start>=0);
  const end=source.indexOf('$$;',start);
  return source.slice(start,end+3);
};
const owner='00000000-0000-4000-a000-000000000001';
const other='00000000-0000-4000-a000-000000000002';
const save=(token,sequence,linked=null,status='active',user=owner,environment='test',effective=false)=>{
  const input={p_user_id:user,p_provider:'google',p_provider_account_id:user,p_provider_subscription_id:token,
    p_google_linked_token:linked,p_environment:environment,p_product_id:'fixture',p_plan:'monthly',
    p_status:status,p_current_period_end:'2099-01-01',p_last_verified_at:new Date(1800000000000+sequence*1000).toISOString()};
  if(effective) {
    input.p_google_replacement_effective=true;
    input.p_current_period_end='2025-01-01';
  }
  return "select public.upsert_subscription_analytics_snapshot('"+JSON.stringify(input)+"'::jsonb);";
};
const status=token=>sql("select status from public.subscription_entitlements where provider_subscription_id='"+token+"'");
test('Google replacement, ownership, stale writes, concurrent replay, rollback and reapplication',async()=>{
  assert.match(container,/^dh-p09c-[a-z0-9-]+$/);
  assert.equal(execFileSync('docker',['inspect','-f','{{.HostConfig.NetworkMode}}',container],{encoding:'utf8'}).trim(),'none');
  sql('create database '+db,'postgres');
  try {
    const schema=read('supabase/schema.sql');
    const table=schema.slice(schema.indexOf('create table if not exists public.subscription_entitlements ('),schema.indexOf('create index if not exists idx_subscription_entitlements_user'));
    sql(`create schema auth;create table auth.users(id uuid primary key);
      insert into auth.users values ('${owner}'),('${other}');
      create function auth.role() returns text language sql as $$ select 'service_role'::text $$;
      ${table}
      create table public.subscription_trial_periods(subscription_id uuid,user_id uuid,started_at timestamptz,ends_at timestamptz);
      ${fn('20261017110000_atomic_stripe_profile_sync.sql','upsert_subscription_entitlement')}
      ${fn('20261113120000_apple_cancellation_ordering_and_membership_read.sql','upsert_subscription_with_cancellation_evidence')}
      ${fn('20261120140000_analytics_scope_contention.sql','upsert_subscription_analytics_snapshot')}`);
    const signature="select pg_get_functiondef('public.upsert_subscription_analytics_snapshot(jsonb,jsonb)'::regprocedure)";
    const before=sql(signature);
    sql("alter table public.subscription_entitlements enable row level security; revoke execute on function public.upsert_subscription_analytics_snapshot(jsonb,jsonb) from public");
    const access = () => sql("select relrowsecurity,proacl from pg_class,pg_proc where relname='subscription_entitlements' and proname='upsert_subscription_analytics_snapshot'");
    const originalAccess=access();
    if(existsSync(forward)){
      sql(read(forward));
      assert.equal(access(),originalAccess);
      sql(read('supabase/rollbacks/'+migration));
      assert.equal(sql(signature),before);
      assert.equal(access(),originalAccess);
      sql(read(forward));
    }
    sql(save('old',1)+save('new',2,'old','pending')+save('new',3,'old','canceled'));
    assert.equal(status('old'),'active');
    sql(save('new',4,'old'));
    assert.equal(status('old'),'revoked');
    sql(save('old',10)+save('new',3,'old','pending'));
    assert.equal(status('old'),'revoked');assert.equal(status('new'),'active');
    assert.throws(()=>sql(save('wrong',6,'new','active',other)));
    assert.throws(()=>sql(save('wrong',6,'new','active',owner,'production')));
    assert.equal(status('wrong'),'');
    sql(save('late-new',6,'late-old')+save('late-old',8));
    assert.equal(status('late-old'),'revoked');
    sql(save('first',1)+save('last',8,'middle')+save('middle',5,'first'));
    assert.equal(status('first'),'revoked');
    assert.equal(status('middle'),'revoked');
    assert.equal(status('last'),'active');
    assert.throws(()=>sql(save('middle',9,'last')));
    await Promise.all([parallel('begin;'+save('next',12,'new')+'select pg_sleep(0.15);commit;'),
      parallel(save('next',12,'new')),parallel(save('new',13))]);
    assert.equal(status('new'),'revoked');assert.equal(status('next'),'active');
    assert.throws(()=>sql(save('sibling',17,'new')));
    assert.equal(status('sibling'),'');
    const protectedFunction=sql(signature);
    let blocked=false;
    try { sql(read('supabase/rollbacks/'+migration)); }
    catch(error) {
      assert.match(String(error.stderr),/Google replacements exist/);
      blocked=true;
    }
    sql(save('new',19)+save('independent',19));
    const duringRollback=status('new');
    assert.equal(status('independent'),'active');
    const afterRollback=sql(signature);
    sql(read(forward));
    sql(save('new',20));
    const afterReapplication=status('new');
    assert.equal(access(),originalAccess);
    sql(save('next',21));
    assert.equal(status('next'),'active');
    const delayed=[];
    for (const state of ['paused','expired','canceled','revoked']) {
      const old='prior-'+state;
      sql(save(old,1)+save(state,2,old,state));
      assert.equal(status(old),'active','a linked token alone is insufficient');
      sql(save(state,3,old,state,owner,'test',true)+save(old,4));
      delayed.push(status(old));
    }
    assert.deepEqual({duringRollback,afterReapplication,delayed},
      {duringRollback:'revoked',afterReapplication:'revoked',delayed:Array(4).fill('revoked')});
    assert.equal(blocked,true);
    assert.equal(afterRollback,protectedFunction);
  } finally {sql('drop database '+db+' with (force)','postgres');}
});
