import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { fresh, as, A, B, read } from './fixtures/scoring/common.mjs';

const migration = '20261227120000_therapist_directory_access.sql';

// Exercise the real handlers against the isolated database, substituting only
// session verification and the PostgREST transport. No external credentials.
function adminRoutes(db, authorised) {
  const code = ts.transpile(readFileSync('src/app/api/admin/[resource]/route.ts', 'utf8'),
    { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
  const routes = {};
  const mocks = {
    '@/lib/admin/guard': { verifyAdmin: async () => authorised },
    '@/lib/safeError': { safeError: String },
    'next/server': { NextResponse: Response },
    '@supabase/supabase-js': { createClient: () => {
      assert.ok(authorised);
      return { from(table) {
        assert.equal(table, 'therapist_directory_settings');
        let update;
        return {
          select(column) { assert.equal(column, 'members_only'); return this; },
          eq(column, value) { assert.equal(column, 'singleton'); assert.equal(value, true); return this; },
          update(input) { update = input; return this; },
          async single() {
            await as(db, 'service_role');
            const result = update
              ? await db.query('update therapist_directory_settings set members_only=$1 where singleton returning members_only', [update.members_only])
              : await db.query('select members_only from therapist_directory_settings where singleton');
            return { data: result.rows[0] };
          },
        };
      }};
    }},
  };
  Function('exports','require','process',code)(routes, name => mocks[name],
    { env: { NEXT_PUBLIC_SUPABASE_URL: 'fixture', SUPABASE_SERVICE_ROLE_KEY: 'fixture' } });
  const context = { params: Promise.resolve({ resource: 'therapist-access' }) };
  return { get: () => routes.GET({}, context), patch: input => routes.PATCH({ json: async () => input }, context) };
}

test('directory access, admin persistence, independent membership boundary and rollback', async t => {
  const db = await fresh();
  t.after(() => db.close());
  const scalar = async sql => Object.values((await db.query(sql)).rows[0])[0];
  await db.exec(`
    create publication supabase_realtime;
    create table user_profile(user_id uuid primary key, manual_pro_grant boolean default false);
    create table subscription_entitlements(user_id uuid, status text, current_period_end timestamptz);
    create table therapists(id int primary key, name text);
    create table daily_tasks(id int);
    create table dad_dates(id int);
    create table journal_entries(id int);
    alter table journal_entries enable row level security;
    create policy fixture_read on journal_entries for select to authenticated using(true);
    grant select on journal_entries to authenticated;
    insert into journal_entries values(1);
    insert into therapists values(1,'Fixture');
    insert into subscription_entitlements values ('${B}','active',now()+interval '1 day');
  `);
  // Reuse the applied policy and entitlement definitions without unrelated
  // daily task, streak or scoring view dependencies.
  const catalogue = read('20261211130000_catalogue_least_privilege.sql');
  const prior = read('20261224100000_membership_access.sql');
  const end = catalogue.indexOf('-- Preserve the existing security-invoker');
  const freeze = prior.indexOf('-- The freeze replay');
  const access = prior.indexOf('-- Only the server can supply');
  const views = prior.indexOf('-- Owner-executed views');
  assert.ok(end > 0 && freeze > 0 && access > freeze && views > access);
  await db.exec(catalogue.slice(0,end) + 'commit;');
  await db.exec(prior.slice(0,freeze) + prior.slice(access,views) + 'commit;');
  await db.exec('update membership_release set required=true');
  const visible = () => scalar('select exists(select from therapists)');
  const permission = () => scalar('select can_access_therapist_directory()');
  const check = async (id, allowed, journal) => {
    await as(db,'authenticated',id);
    assert.equal(await permission(), allowed);
    assert.equal(await visible(), allowed === true);
    assert.equal(await scalar('select exists(select from journal_entries)'), journal);
  };
  await as(db,'authenticated',A);
  assert.equal(await visible(),false);
  await as(db,'postgres');
  await db.exec(read(migration));
  assert.equal(await scalar("select exists(select from pg_publication_tables where pubname='supabase_realtime' and tablename='therapist_directory_settings')"),true);
  await as(db,'anon');
  await assert.rejects(visible(),/permission denied/);
  await assert.rejects(permission(),/permission denied/);
  await assert.rejects(db.query('select * from therapist_directory_settings'),/permission denied/);
  await check(A,true,false);
  await check(B,true,true);
  await assert.rejects(db.query('update therapist_directory_settings set members_only=true'),/permission denied/);
  await assert.rejects(db.query('delete from therapists'),/permission denied/);
  await as(db,'postgres');
  await db.exec(`insert into subscription_entitlements values ('${A}','active',now()-interval '1 day')`);
  await check(A,true,false);

  const forbidden = adminRoutes(db,false);
  assert.equal((await forbidden.get()).status,403);
  assert.equal((await forbidden.patch({members_only:true})).status,403);
  const admin = adminRoutes(db,true);
  for (const input of [null,{}, {members_only:'false'}, {members_only:true, singleton:false}]) {
    assert.equal((await admin.patch(input)).status,400);
  }
  assert.deepEqual(await (await admin.get()).json(),{members_only:false});
  assert.equal((await admin.patch({members_only:true})).status,200);
  assert.deepEqual(await (await admin.get()).json(),{members_only:true});
  await db.exec("update therapists set name='Updated' where id=1");
  await check(A,false,false);
  await check(B,true,true);
  assert.equal(await scalar('select name from therapists'),'Updated');
  await as(db,'postgres');
  await db.exec('update membership_release set required=false');
  await check(A,false,true);
  await as(db,'postgres');
  await db.exec(`insert into user_profile values ('${A}',true)`);
  await check(A,true,true);
  await as(db,'postgres');
  await db.exec(`update user_profile set manual_pro_grant=false;
    insert into employer_memberships values ('${A}','${B}',now()-interval '1 hour',now()+interval '1 day')`);
  await check(A,true,true);
  await as(db,'postgres');
  await db.exec('delete from employer_memberships; update membership_release set required=true');
  assert.equal((await admin.patch({members_only:false})).status,200);
  await check(A,true,false);
  await as(db,'postgres');
  await db.exec('delete from therapist_directory_settings');
  await check(A,null,false);
  await check(B,null,true);
  assert.equal((await admin.get()).status,503);
  assert.equal((await admin.patch({members_only:false})).status,503);
  await as(db,'postgres');
  await db.exec(read('../rollbacks/' + migration));
  await as(db,'authenticated',A);
  assert.equal(await visible(),false);
  await as(db,'authenticated',B);
  assert.equal(await visible(),true);
  assert.equal(await scalar('select name from therapists'),'Updated');
});
