import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';
const require=createRequire(import.meta.url);
function load(path,mocks={}) { const exports={};vm.runInNewContext(ts.transpileModule(readFileSync(path,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{exports,require:id=>id in mocks?mocks[id]:require(id),process,Buffer,Date,Response,Request,AbortSignal,fetch,console});return exports; }
const contract=load('src/lib/analytics/contract.ts');
const api=load('src/lib/analytics/service.ts',{'./contract':contract});
const owner='11111111-1111-4111-8111-111111111111',id='22222222-2222-4222-8222-222222222222',consent='33333333-3333-4333-8333-333333333333';
const event=()=>({version:1,id,event:'app_opened',timestamp:new Date().toISOString(),properties:{}});
const body=()=>({action:'capture',owner,consent,secret:id+consent,event:event()});
test('invalid properties and fabricated billing facts never reach RPC',async()=>{
 const admin={rpc:()=>{throw Error('must not run');}};
 for(const e of [{...event(),properties:{email:'private'}},{...event(),event:'trial_started'},{...event(),owner:'other'}])await assert.rejects(api.ingest(admin,{...body(),event:e},owner),e=>e.status===400);
});
test('verified owner mismatch and anonymous assertion are rejected',async()=>{
 await assert.rejects(api.ingest({},body(),null),e=>e.status===403);
 await assert.rejects(api.ingest({},body(),id),e=>e.status===403);
});
test('durable receipt uses verified identity and hashed capability, duplicates return same event',async()=>{
 const calls=[];const admin={rpc:async(name,args)=>{calls.push([name,args]);return {data:'accepted'};}};
 const b=body();assert.equal((await api.ingest(admin,b,owner)).accepted,id);await api.ingest(admin,b,owner);
 assert.deepEqual(calls[0],calls[1]);assert.equal(calls[0][1].p_owner,owner);assert.equal(calls[0][1].p_hash.length,64);assert.notEqual(calls[0][1].p_hash,b.secret);
});
test('withdrawal capability cannot create events or return data',async()=>{
 let args;const response=await api.ingest({rpc:async(_n,a)=>{args=a;return {data:'withdrawn'};}},{...body(),action:'withdraw'},null);
 assert.equal(response.withdrawn,true);assert.equal(args.p_event,null);assert.equal(args.p_withdraw,true);
});
test('payload streaming enforces 8KB even without Content-Length',async()=>{
 await assert.rejects(api.limitedBody(new Request('https://fixture.invalid',{method:'POST',headers:{'Content-Type':'application/json'},body:' '.repeat(8193)})),e=>e.status===400);
});
test('worker authentication rejects missing, wrong and differently sized credentials',()=>{
 assert.equal(api.workerAuthorized(null,'abc'),false);assert.equal(api.workerAuthorized('Bearer a','abc'),false);assert.equal(api.workerAuthorized('Bearer abd','abc'),false);assert.equal(api.workerAuthorized('Bearer abc','abc'),true);
});
test('provider retries preserve dedupe tuple and original timestamp',async()=>{
 process.env.ANALYTICS_POSTHOG_CAPTURE_HOST='https://eu.i.posthog.com';process.env.ANALYTICS_POSTHOG_TOKEN='fixture';
 const item={id,lease:id,lease_until:new Date(Date.now()+60000).toISOString(),consent_id:consent,distinct_id:owner,event:'app_opened',occurred_at:new Date(Date.now()-10000).toISOString(),created_at:new Date().toISOString(),properties:{},attempts:1};
 const requests=[];const transport=async(_u,init)=>{requests.push(init);return Response.json({results:{[id]:{result:'ok'}}});};
 assert.equal(await api.deliver(item,transport),'sent');assert.equal(await api.deliver({...item,attempts:2},transport),'sent');
 assert.equal(requests[0].body,requests[1].body);assert.equal(requests[0].headers['PostHog-Request-Id'],requests[1].headers['PostHog-Request-Id']);
 assert.equal(JSON.parse(requests[0].body).batch[0].options.disable_skew_correction,true);
 assert.equal(await api.deliver(item,async()=>new Response('',{status:503})),'retry');
 assert.equal(await api.deliver(item,async()=>Response.json({results:{[id]:{result:'drop'}}})),'failed');
});
test('worker stays paused without remote retention approval but still cleans local retention',async()=>{
 delete process.env.ANALYTICS_REMOTE_RETENTION_APPROVED;process.env.ANALYTICS_DELIVERY_ENABLED='true';const calls=[];
 const result=await api.runAnalyticsWorker({rpc:async n=>{calls.push(n);return {};}});assert.equal(result.paused,true);assert.deepEqual(calls,['cleanup_optional_analytics','recover_analytics_actions']);
});
test('remote cleanup requires provider completion and zero remaining events', async () => {
  const { erasePosthogOwner } = load(
    'src/lib/analytics/privacy.ts',
    { './service': api, './contract': contract },
  );

  process.env.ANALYTICS_POSTHOG_API_HOST = 'https://eu.posthog.com';
  process.env.POSTHOG_PROJECT_ID = '145008';
  process.env.POSTHOG_API_KEY = 'fixture';

  const p = {};
  let saved = 0;
  let complete = false;
  const paths = [];

  const transport = async url => {
    paths.push(url);

    if (url.includes('/deletion_status/')) {
      return Response.json({
        results: [{
          status: complete ? 'completed' : 'pending',
          delete_verified_at: complete ? new Date().toISOString() : null,
        }],
      });
    }

    if (url.includes('/persons/?')) {
      return Response.json({
        results: complete ? [] : [{ uuid: id, distinct_ids: [owner] }],
        next: null,
      });
    }

    if (url.includes('/query/')) {
      return Response.json({ results: [[0]], is_cached: false });
    }

    return Response.json({ persons_queued_for_deletion: 1 });
  };

  assert.equal(await erasePosthogOwner(owner, p, async () => saved++, transport), false);
  assert.equal(saved, 4);
  assert.ok(paths.some(path =>
    path.includes('/projects/145008/') &&
    path.includes('bulk_delete')
  ), 'primary deletion starts before legacy verification');

  assert.equal(await erasePosthogOwner(owner, p, async () => saved++, transport), false);

  complete = true;

  assert.equal(await erasePosthogOwner(owner, p, async () => saved++, transport), false);
  assert.equal(await erasePosthogOwner(owner, p, async () => saved++, transport), true);
  assert.ok(paths.some(path => path.includes('/projects/162656/')));
  assert.ok(paths.some(path => path.includes('/projects/145008/')));

  assert.equal(paths.filter(path => path.includes('bulk_delete')).length, 2);
});

test('ingestion route authenticates the asserted owner and fails closed when disabled',async()=>{
 process.env.ANALYTICS_INGEST_ENABLED='true';process.env.ANALYTICS_PRIVACY_ENABLED='true';
 let token,verified;
 const admin={auth:{getUser:async t=>{token=t;return {data:{user:{id:owner}}};}}};
 const route=load('src/app/api/analytics/events/route.ts',{
  '@/utils/supabase/admin':{createAdminSupabaseClient:()=>admin},
  '@/utils/supabase/server':{createServerSupabaseClient:()=>{throw Error('no cookies for native');}},
  '@/lib/analytics/service':{...api,rateLimit:async()=>{},ingest:async(_a,b,o)=>{verified=o;return api.ingest({rpc:async()=>({data:'accepted'})},b,o);}},
 });
 const req=(payload,bearer='fixture-token')=>new Request('https://fixture.invalid/api/analytics/events',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${bearer}`},body:JSON.stringify(payload)});
 assert.equal((await route.POST(req(body()))).status,200);assert.equal(token,'fixture-token');assert.equal(verified,owner);
 assert.equal((await route.POST(req({...body(),owner:id}))).status,403);
 process.env.ANALYTICS_INGEST_ENABLED='false';assert.equal((await route.POST(req(body()))).status,503);
});

test('worker rechecks revoked claims without making a provider call',async()=>{
 process.env.ANALYTICS_REMOTE_RETENTION_APPROVED='true';process.env.ANALYTICS_DELIVERY_ENABLED='true';process.env.ANALYTICS_PRIVACY_ENABLED='true';
 let claims=0,sends=0;
 const result=await api.runAnalyticsWorker({rpc:async name=>name==='claim_optional_analytics'?{data:claims++===0?[{id,lease:id}]:[]}:name==='authorize_optional_analytics'?{data:false}:{}},async()=>{sends++;throw Error('must not send');});
 assert.equal(result.sent,0);assert.equal(sends,0);
 delete process.env.ANALYTICS_REMOTE_RETENTION_APPROVED;
});

test('worker route rejects unauthorized invocation before accessing database',async()=>{
 process.env.ANALYTICS_WORKER_SECRET='fixture-worker';let calls=0;
 const route=load('src/app/api/analytics/process/route.ts',{'@/utils/supabase/admin':{createAdminSupabaseClient:()=>{calls++;return {};}},'@/lib/analytics/service':{...api,runAnalyticsWorker:async()=>({paused:true,sent:0})}});
 assert.equal((await route.POST(new Request('https://fixture.invalid',{method:'POST'}))).status,401);assert.equal(calls,0);
 const result=await route.POST(new Request('https://fixture.invalid',{method:'POST',headers:{Authorization:'Bearer fixture-worker'}}));assert.equal(result.status,200);assert.equal(calls,1);assert.equal(result.headers.get('cache-control'),'private, no-store');
});

test('malformed remote count cannot be mistaken for successful erasure',async()=>{
 const {erasePosthogOwner}=load('src/lib/analytics/privacy.ts',{'./service':api,'./contract':contract});
 await assert.rejects(erasePosthogOwner(owner,{analyticsPersons:[],analyticsDeletionRequested:true,analyticsAliases:[owner],analyticsDiscoveryComplete:true},async()=>{},async()=>Response.json({results:[[null]]})),e=>e.code==='posthog_cleanup_invalid');
});

test('web requires explicit grant, renews known capability and never creates account consent on login',async()=>{
 const rows=new Map(),calls=[],listeners={};const exports={};let storageFailed=false;
 const window={localStorage:{getItem:k=>rows.get(k)??null,setItem:(k,v)=>{if(storageFailed)throw Error('storage');rows.set(k,v);},removeItem:k=>rows.delete(k)},location:{hostname:'fixture.invalid'},addEventListener:(name,fn)=>listeners[name]=fn};
 vm.runInNewContext(ts.transpileModule(readFileSync('src/lib/analytics.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{
 exports,require:()=>contract,window,document:{cookie:''},process:{env:{NEXT_PUBLIC_ANALYTICS_ENABLED:'true'}},crypto:require('node:crypto'),AbortController,AbortSignal,setTimeout,clearTimeout,
 fetch:async(_url,init)=>{calls.push(init);const b=JSON.parse(init.body);return Response.json(b.action==='grant'||b.action==='renew'?{owner:b.owner,consent,secret:id+consent,expiresAt:new Date(Date.now()+30*86400000).toISOString()}:b.action==='withdraw'?{withdrawn:true}:{});},
 });
 const tick=()=>new Promise(r=>setImmediate(r));const captures=()=>calls.filter(c=>JSON.parse(c.body).action==='capture');
 exports.initAnalytics();await tick();assert.equal(calls.length,0);
 rows.set(exports.ANALYTICS_CONSENT_KEY,'granted');exports.initAnalytics(true);await tick();
 assert.equal(JSON.parse(captures()[0].body).event.event,'$pageview');assert.equal(JSON.parse(captures()[0].body).owner,null);
 exports.initAnalytics();await tick();assert.equal(captures().length,1);
 exports.identifyAnalyticsUser(owner,{email:'must-not-send'});await tick();exports.trackEvent('app_opened');assert.equal(captures().length,1,'login cannot grant consent');
 exports.initAnalytics(true);await tick();exports.trackEvent('app_opened');assert.equal(captures().length,2);
 assert.equal(JSON.parse(captures()[1].body).owner,owner);assert.ok(!captures()[1].body.includes('must-not-send'));
 exports.identifyAnalyticsUser(id);await tick();exports.trackEvent('app_opened');assert.equal(captures().length,2);
 storageFailed=true;exports.withdrawAnalyticsConsent();await tick();exports.trackEvent('app_opened');assert.equal(captures().length,2);
 assert.ok(calls.some(c=>JSON.parse(c.body).action==='withdraw'));
 storageFailed=false;listeners.online();await tick();assert.equal(captures().length,2);
});

test('deletion waits for local leases and remote erasure without exhausting pending retries',async()=>{
 process.env.ANALYTICS_PRIVACY_ENABLED='true';
 let drained=false,remoteDone=false,remoteCalls=0;const patches=[];
 class PrivacyError extends Error {constructor(code){super(code);this.code=code;}}
 const deletion=load('src/lib/privacy/deletion.ts',{
  './auth':{PrivacyError},'./operations':{checkpoint:async(_a,_o,p)=>patches.push(p)},
  './external-cleanup':{openCleanup:JSON.parse},
  '@/lib/analytics/privacy':{erasePosthogOwner:async()=>{remoteCalls++;return remoteDone;}},
 });
 const op={user_id:owner,attempts:1,account_removed_at:'fixture',checkpoint:{external:'{}',storage:true,onesignal:true}};
 const admin={rpc:async(name)=>({data:name==='prepare_analytics_erasure'?(drained?'required':'draining'):null})};
 await deletion.processDeletion(admin,op);
 assert.equal(remoteCalls,0);
 assert.equal(patches.at(-1).state,'cleanup_pending');
 assert.equal(patches.at(-1).attempts,0);
 assert.equal(patches.at(-1).lease_token,null);
 assert.equal(patches.at(-1).lease_until,null);
 assert.ok(patches.at(-1).next_attempt_at);

 drained=true;
 await deletion.processDeletion(admin,op);
 assert.equal(remoteCalls,1);
 assert.equal(patches.at(-1).state,'cleanup_pending');
 assert.equal(patches.at(-1).checkpoint.analyticsPrepared,true);
 assert.equal(patches.at(-1).attempts,0);
 assert.equal(patches.at(-1).lease_token,null);

 await deletion.processDeletion(admin,{...op,attempts:8});
 assert.equal(remoteCalls,2);
 assert.equal(patches.at(-1).state,'cleanup_pending');
 assert.equal(patches.at(-1).attempts,7);
 assert.equal(patches.at(-1).lease_token,null);
 assert.equal(patches.at(-1).lease_until,null);
 assert.ok(!patches.some(p=>p.state==='completed'));

 remoteDone=true;
 await deletion.processDeletion(admin,op);
 assert.equal(patches.at(-1).state,'completed');
 assert.ok(patches.some(p=>p.checkpoint?.analytics===true));
});

test('remote erasure with missing credentials is a failure even when collection/delivery flags are disabled',async()=>{
 const {erasePosthogOwner}=load('src/lib/analytics/privacy.ts',{'./service':api,'./contract':contract});
 const saved=process.env.POSTHOG_API_KEY;delete process.env.POSTHOG_API_KEY;
 process.env.ANALYTICS_DELIVERY_ENABLED='false';process.env.ANALYTICS_PRIVACY_ENABLED='false';
 try {await assert.rejects(erasePosthogOwner(owner,{},async()=>{},async()=>{throw Error('no provider call');}),e=>e.code==='posthog_cleanup_configuration_required');}
 finally {if(saved)process.env.POSTHOG_API_KEY=saved;}
});

test('worker authorizes durable exposure before an uncertain provider request and records retry',async()=>{
 process.env.ANALYTICS_DELIVERY_ENABLED='true';process.env.ANALYTICS_PRIVACY_ENABLED='true';process.env.ANALYTICS_REMOTE_RETENTION_APPROVED='true';
 process.env.ANALYTICS_POSTHOG_CAPTURE_HOST='https://eu.i.posthog.com';process.env.ANALYTICS_POSTHOG_TOKEN='fixture';
 const stages=[];let claimed=false;const item={id,lease:id,lease_until:new Date(Date.now()+60000).toISOString(),consent_id:consent,distinct_id:owner,event:'app_opened',occurred_at:new Date().toISOString(),created_at:new Date().toISOString(),properties:{},attempts:1};
 const admin={rpc:async(name,args)=>{stages.push(name);if(name==='claim_optional_analytics'){const data=claimed?[]:[item];claimed=true;return {data};}if(name==='finish_optional_analytics'){assert.equal(args.p_result,'retry');return {data:true};}return {data:true};}};
 await api.runAnalyticsWorker(admin,async()=>{stages.push('provider');throw Error('lost response');});
 assert.ok(stages.indexOf('authorize_optional_analytics')<stages.indexOf('provider'));
 assert.ok(stages.indexOf('finish_optional_analytics')>stages.indexOf('provider'));
 delete process.env.ANALYTICS_REMOTE_RETENTION_APPROVED;
});

test('native registration correlates rate-configuration failure before issue RPC and successful grant after verification',async()=>{
 process.env.ANALYTICS_INGEST_ENABLED='true';process.env.ANALYTICS_PRIVACY_ENABLED='true';
 const priorSecret=process.env.ANALYTICS_RATE_SECRET,priorTrust=process.env.ANALYTICS_TRUST_VERCEL_IP;
 delete process.env.ANALYTICS_RATE_SECRET;process.env.ANALYTICS_TRUST_VERCEL_IP='true';
 const calls=[];const admin={auth:{getUser:async()=>({data:{user:{id:owner}}})},rpc:async(name,args)=>{calls.push({name,args});return {data:name==='analytics_rate_limit'?true:{consent,expiresAt:new Date(Date.now()+30*86400000).toISOString()}};}};
 const route=load('src/app/api/analytics/events/route.ts',{
 '@/utils/supabase/admin':{createAdminSupabaseClient:()=>admin},'@/utils/supabase/server':{createServerSupabaseClient:()=>{throw Error('native must use verified bearer');}},'@/lib/analytics/service':api});
 const req=()=>new Request('https://fixture.invalid/api/analytics/events',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer fixture','x-vercel-forwarded-for':'192.0.2.1','X-Analytics-Request-ID':id},body:JSON.stringify({action:'grant',owner})});
 try {
  let response=await route.POST(req());assert.equal(response.status,503);assert.equal(response.headers.get('x-analytics-request-id'),id);assert.equal(response.headers.get('x-analytics-failure-code'),'configuration_required');assert.equal(calls.length,0);
  process.env.ANALYTICS_RATE_SECRET='fixture';response=await route.POST(req());assert.equal(response.status,200);assert.equal(response.headers.get('x-analytics-request-id'),id);
  const saved=await response.json();assert.equal(saved.owner,owner);assert.equal(saved.consent,consent);assert.equal(saved.secret.length,72);
  assert.equal(calls[1].name,'issue_analytics_consent');assert.equal(calls[1].args.p_owner,owner);assert.notEqual(calls[1].args.p_hash,saved.secret);
 } finally {if(priorSecret===undefined)delete process.env.ANALYTICS_RATE_SECRET;else process.env.ANALYTICS_RATE_SECRET=priorSecret;if(priorTrust===undefined)delete process.env.ANALYTICS_TRUST_VERCEL_IP;else process.env.ANALYTICS_TRUST_VERCEL_IP=priorTrust;}
});
test('maintenance-only endpoint authenticates and cannot dispatch even with delivery enabled',async()=>{
 // Real billing module: with collection off its journal drain makes no database call.
 const billingApi=load('src/lib/analytics/billing.ts',{'./contract':contract});
 const calls=[];const admin={rpc:async(name)=>{calls.push(name);return {data:0};}};
 const old=process.env.ANALYTICS_WORKER_SECRET, oldDelivery=process.env.ANALYTICS_DELIVERY_ENABLED;process.env.ANALYTICS_WORKER_SECRET='fixture';process.env.ANALYTICS_DELIVERY_ENABLED='true';
 try {
 const route=load('src/app/api/analytics/maintenance/route.ts',{'@/utils/supabase/admin':{createAdminSupabaseClient:()=>admin},'@/lib/analytics/service':api,'@/lib/analytics/billing':billingApi});
 assert.equal((await route.POST(new Request('https://fixture.invalid',{method:'POST'}))).status,401);assert.deepEqual(calls,[]);
 const response=await route.POST(new Request('https://fixture.invalid',{method:'POST',headers:{Authorization:'Bearer fixture'}}));
 assert.equal(response.status,200);assert.deepEqual(calls,['cleanup_optional_analytics','recover_analytics_actions']);
 } finally {if(old===undefined)delete process.env.ANALYTICS_WORKER_SECRET;else process.env.ANALYTICS_WORKER_SECRET=old;if(oldDelivery===undefined)delete process.env.ANALYTICS_DELIVERY_ENABLED;else process.env.ANALYTICS_DELIVERY_ENABLED=oldDelivery;}
});

test('legacy failure prevents primary-only erasure success and wrong configured project sends nothing',async()=>{
 const {erasePosthogOwner}=load('src/lib/analytics/privacy.ts',{'./service':api,'./contract':contract});
 process.env.POSTHOG_API_KEY='fixture';process.env.POSTHOG_PROJECT_ID='145008';process.env.ANALYTICS_POSTHOG_API_HOST='https://eu.posthog.com';
 const paths=[];await assert.rejects(erasePosthogOwner(owner,{},async()=>{},async url=>{paths.push(url);return new Response('',{status:503});}),e=>e.code==='posthog_cleanup_unavailable');
 assert.equal(paths.length,1);assert.match(paths[0],/projects\/162656\//);
 process.env.POSTHOG_PROJECT_ID='162656';await assert.rejects(erasePosthogOwner(owner,{},async()=>{},async()=>{throw Error('must not send');}),e=>e.code==='posthog_cleanup_configuration_required');
 process.env.POSTHOG_PROJECT_ID='145008';
});

test('primary failure cannot complete deletion after legacy is verified empty',async()=>{
 const {erasePosthogOwner}=load('src/lib/analytics/privacy.ts',{'./service':api,'./contract':contract});
 process.env.POSTHOG_API_KEY='fixture';process.env.POSTHOG_PROJECT_ID='145008';process.env.ANALYTICS_POSTHOG_API_HOST='https://eu.posthog.com';
 const progress={analyticsPersons:[],analyticsAliases:[owner],analyticsDiscoveryComplete:true,analyticsDeletionRequested:true};const paths=[];
 await assert.rejects(erasePosthogOwner(owner,progress,async()=>{},async url=>{
   paths.push(url);if(url.includes('/145008/'))return new Response('',{status:403});
   if(url.includes('/query/'))return Response.json({results:[[0]],is_cached:false});
   return Response.json({results:[],next:null});
 }),e=>e.code==='posthog_cleanup_unavailable');
 assert.ok(paths.some(p=>p.includes('/162656/')));assert.ok(paths.some(p=>p.includes('/145008/')));
});
test('cached or unknown freshness never completes either project erasure',async()=>{
 const {erasePosthogOwner}=load('src/lib/analytics/privacy.ts',{'./service':api,'./contract':contract});
 process.env.POSTHOG_API_KEY='fixture';process.env.POSTHOG_PROJECT_ID='145008';process.env.ANALYTICS_POSTHOG_API_HOST='https://eu.posthog.com';
 for(const project of ['162656','145008'])for(const cached of [true,undefined]){
  const ready=()=>({analyticsPersons:[],analyticsAliases:[owner],analyticsDiscoveryComplete:true,analyticsDeletionRequested:true});
  const progress={...ready(),analyticsProject145008:ready()};
  await assert.rejects(erasePosthogOwner(owner,progress,async()=>{},async(url,init)=>{
   if(url.includes('/query/')){assert.equal(JSON.parse(init.body).refresh,'force_blocking');return Response.json({results:[[0]],is_cached:url.includes('/'+project+'/')?cached:false});}
   return Response.json({results:[],next:null});
  }),e=>e.code==='posthog_cleanup_invalid');
 }
});


test('either pending project allows the other to progress without completing erasure', async () => {
  const {erasePosthogOwner} = load(
    'src/lib/analytics/privacy.ts',
    {'./service':api,'./contract':contract}
  );

  process.env.POSTHOG_API_KEY = 'fixture';
  process.env.POSTHOG_PROJECT_ID = '145008';
  process.env.ANALYTICS_POSTHOG_API_HOST = 'https://eu.posthog.com';

  for (const pendingProject of ['162656', '145008']) {
    const progress = {};
    const requests = [];
    let pending = true;

    const transport = async (url, init) => {
      requests.push(url);
      const project = url.includes('/162656/') ? '162656' : '145008';

      if (url.includes('/bulk_delete/')) {
        const body = JSON.parse(init.body);
        assert.equal(body.delete_events, true);
        assert.equal(body.delete_recordings, true);
        return Response.json({});
      }

      if (url.includes('/deletion_status/')) {
        const blocked = pending && project === pendingProject;
        return Response.json({
          results: [{
            status: blocked ? 'pending' : 'completed',
            delete_verified_at: blocked ? null : new Date().toISOString()
          }],
          next: null
        });
      }

      if (url.includes('/query/')) {
        return Response.json({results:[[0]],is_cached:false});
      }

      const state = project === '162656'
        ? progress
        : progress.analyticsProject145008;

      return Response.json({
        results: state?.analyticsDeletionRequested
          ? []
          : [{uuid:id,distinct_ids:[owner]}],
        next:null
      });
    };

    const run = () => erasePosthogOwner(
      owner, progress, async()=>{}, transport
    );

    assert.equal(await run(), false);

    for (let i=0;i<3;i++) {
      assert.equal(await run(), false);
    }

    const other = pendingProject === '162656' ? '145008' : '162656';

    assert.ok(requests.some(url =>
      url.includes('/'+other+'/') && url.includes('/query/')
    ), 'unblocked project reaches event verification');

    assert.equal(requests.filter(url =>
      url.includes('/bulk_delete/')
    ).length, 2);

    pending = false;
    assert.equal(await run(), false);
    assert.equal(await run(), true);
  }
});
function browser(cookie='') {
 const rows=new Map(),calls=[],listeners={},api={};
 const window={localStorage:{getItem:k=>rows.get(k)??null,setItem:(k,v)=>rows.set(k,v),removeItem:k=>rows.delete(k)},
  location:{hostname:'fixture.invalid',pathname:'/',reload(){window.reloaded=true;}},addEventListener:(key,fn)=>listeners[key]=fn};
 const boot=()=>{
  const exports={};
  vm.runInNewContext(ts.transpileModule(readFileSync('src/lib/analytics.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,{
   exports,require:()=>contract,window,document:{cookie},process:{env:{NEXT_PUBLIC_ANALYTICS_ENABLED:'true'}},crypto:require('node:crypto'),AbortController,AbortSignal,setTimeout,clearTimeout,
   fetch:async(_,init)=>{
    const b=JSON.parse(init.body);calls.push(b);
    if(b.action==='registration'&&api.offline)throw Error('lost acknowledgement');
    return Response.json(b.action==='grant'?{owner:b.owner,consent,secret:id+consent,expiresAt:new Date(Date.now()+30*86400000).toISOString()}:{accepted:true,withdrawn:true});
   },
  });
  return exports;
 };
 return Object.assign(api,{rows,calls,listeners,window,boot,registrations:()=>calls.filter(c=>c.action==='registration')});
}
const settleBrowser=()=>new Promise(r=>setImmediate(r));
function consentCommands(h) {
 return (h.window.dataLayer??[]).filter(item=>item[0]==='consent').map(item=>{
  assert.equal(Object.prototype.toString.call(item),'[object Arguments]');
  const {analytics_storage,...ads}=item[2];
  assert.deepEqual(ads,{ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});
  return [item[1],analytics_storage];
 });
}
test('Google defaults before consent, grant and withdrawal update only once without sending page views',async()=>{
 const h=browser(),web=h.boot();
 web.initAnalytics();web.initAnalytics();await settleBrowser();
 assert.deepEqual([...consentCommands(h)],[['default','denied']]);
 h.rows.set(web.ANALYTICS_CONSENT_KEY,'granted');
 web.initAnalytics(true);web.initAnalytics();await settleBrowser();
 assert.deepEqual([...consentCommands(h)],[['default','denied'],['update','granted']]);
 assert.equal(h.calls.filter(c=>c.event?.event==='$pageview').length,1);
 assert.equal(h.window.dataLayer.length,2);
 web.withdrawAnalyticsConsent();await settleBrowser();
 assert.deepEqual(consentCommands(h).at(-1),['update','denied']);
 assert.ok(h.calls.some(c=>c.action==='withdraw'));
});
test('CookieYes conflicts require fresh website consent, including encoded denials',async()=>{
 for(const [stored,cookie] of [['granted','consent:yes,action:yes,analytics:no'],['granted','consent%3Ano%2Canalytics%3Ano'],['denied','consent:yes,analytics:yes']]){
  const h=browser('other=value; cookieyes-consent='+cookie),web=h.boot();
  h.rows.set(web.ANALYTICS_CONSENT_KEY,stored);
  web.initAnalytics();await settleBrowser();
  assert.equal(web.readAnalyticsConsent(),null);
  assert.equal(h.rows.has(web.ANALYTICS_CONSENT_KEY),false,'legacy choice cannot return when CookieYes expires');
  assert.equal(h.calls.length,0);
  assert.deepEqual([...consentCommands(h)],[['default','denied']]);
  web.saveAnalyticsConsent('granted');web.initAnalytics(true);await settleBrowser();
  assert.equal(h.boot().readAnalyticsConsent(),'granted');
  assert.deepEqual(consentCommands(h).at(-1),['update','granted']);
  web.saveAnalyticsConsent('denied');web.withdrawAnalyticsConsent();
  assert.equal(h.boot().readAnalyticsConsent(),'denied');
 }
});
test('CookieYes alone cannot grant analytics and cross-tab changes use current storage',async()=>{
 const h=browser('cookieyes-consent=consent:yes,analytics:yes'),web=h.boot();
 web.initAnalytics();await settleBrowser();
 assert.deepEqual([...consentCommands(h)],[['default','denied']]);
 web.saveAnalyticsConsent('granted');
 h.listeners.storage({key:web.ANALYTICS_CONSENT_KEY,newValue:h.rows.get(web.ANALYTICS_CONSENT_KEY)});
 h.listeners.storage({key:web.ANALYTICS_CONSENT_KEY,newValue:'denied'});
 assert.deepEqual(consentCommands(h).at(-1),['update','granted']);
 h.rows.clear();h.listeners.storage({key:null,newValue:null});
 assert.deepEqual(consentCommands(h).at(-1),['update','denied']);
 assert.equal(h.calls.length,0);
});
test('new signup waits for matching session and original consent, survives restart and acknowledgement loss',async()=>{
 const h=browser(),web=h.boot();
 h.rows.set(web.ANALYTICS_CONSENT_KEY,'granted');web.initAnalytics(true);await settleBrowser();
 web.rememberRegistration({id:owner,identities:[]});
 web.identifyAnalyticsUser(owner);await settleBrowser();assert.equal(h.registrations().length,0);
 web.resetAnalyticsUser();
 web.rememberRegistration({id:owner,identities:[{}]});
 assert.equal(h.registrations().length,0);
 const next=h.boot();next.initAnalytics();h.offline=true;
 next.identifyAnalyticsUser(owner);next.identifyAnalyticsUser(owner);await settleBrowser();
 assert.equal(h.registrations().length,1);
 h.offline=false;h.listeners.online();await settleBrowser();
 assert.deepEqual(h.registrations()[0],h.registrations()[1]);
 assert.deepEqual(Object.keys(h.registrations()[0]).sort(),['action','consent','owner','secret']);
 next.identifyAnalyticsUser(owner);await settleBrowser();assert.equal(h.registrations().length,2);
});
test('no signup from ordinary login, switched account or withdrawal',async()=>{
 for(const mode of ['login','switch','withdraw','denied']){
  const h=browser(),web=h.boot();
  if(mode!=='denied')h.rows.set(web.ANALYTICS_CONSENT_KEY,'granted');
  web.initAnalytics(true);await settleBrowser();
  if(mode!=='login')web.rememberRegistration({id:owner,identities:[{}]});
  if(mode==='withdraw')web.withdrawAnalyticsConsent();
  web.identifyAnalyticsUser(mode==='switch'?id:owner);await settleBrowser();
  assert.equal(h.registrations().length,0);
 }
});
test('cross-tab rejection aborts consent and requests a reload for already started GTM',async()=>{
 const h=browser(),web=h.boot();h.rows.set(web.ANALYTICS_CONSENT_KEY,'granted');
 web.initAnalytics(true);await settleBrowser();
 h.window.dataLayer=[{event:'gtm.js'}];
 h.rows.set(web.ANALYTICS_CONSENT_KEY,'denied');
 h.listeners.storage({key:web.ANALYTICS_CONSENT_KEY,newValue:'denied'});
 web.trackEvent('app_opened');await settleBrowser();
 assert.equal(h.window.reloaded,true);
 assert.ok(h.calls.some(c=>c.action==='withdraw'));
 assert.ok(!h.calls.some(c=>c.event?.event==='app_opened'));
});
test('sensitive routes and credential-bearing URLs never start optional analytics',async()=>{
 for(const url of [{pathname:'/auth/callback'},{pathname:'/privacy-request/confirm'},{pathname:'/privacy-request'},{search:'?code=fixture'},{hash:'#access_token=fixture'},{search:'?email=fixture'}]){
  const h=browser(),web=h.boot();Object.assign(h.window.location,url);
  h.rows.set(web.ANALYTICS_CONSENT_KEY,'granted');web.initAnalytics(true);await settleBrowser();
  assert.equal(h.calls.length,0);
 }
});
test('consent from a second tab updates the active page without issuing a second grant',async()=>{
 const h=browser(),web=h.boot(),exports={},effects=[],state=[],scripts=[];
 const document={createElement:()=>({}),head:{appendChild:s=>scripts.push(s)},getElementById:id=>scripts.find(s=>s.id===id)};
 h.window.removeEventListener=key=>delete h.listeners[key];
 let i=0;
 const react={useRef:()=>({}),useEffect:fn=>effects.push(fn),useState:initial=>{
   const index=i++;state[index]??=initial;return [state[index],v=>{state[index]=v;}];
 }};
 const jsx=(type,props)=>({type,props});
 vm.runInNewContext(ts.transpileModule(readFileSync('src/components/analytics/AnalyticsConsent.tsx','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2020}}).outputText,{
   exports,window:h.window,document,require:name=>name==='next/navigation'?{usePathname:()=>h.window.location.pathname,useSearchParams:()=>h.window.location.search}:name==='react'?react:name==='react/jsx-runtime'?{jsx,jsxs:jsx}:name==='@/lib/analytics'?web:{default:name},
 });
 const render=()=>{i=0;return exports.default().props.children[0];};
 render();effects.splice(0).forEach(fn=>fn());await settleBrowser();
 assert.equal(render(),false);
 h.rows.set(web.ANALYTICS_CONSENT_KEY,'granted');
 h.listeners.storage({key:web.ANALYTICS_CONSENT_KEY,newValue:'granted'});await settleBrowser();
 const slot=render();
 assert.ok(slot);
 h.window.location.search='?code=fixture';
 const child=slot.props.children;
 const runEffect=()=>{effects.length=0;child.type();return effects[0]();};
 let cleanup=runEffect();
 assert.equal(scripts.length,0,'deferred bootstrap must recheck the current URL');
 cleanup();
 h.window.location.search='';
 h.rows.set(web.ANALYTICS_CONSENT_KEY,'denied');
 cleanup=runEffect();assert.equal(scripts.length,0);cleanup();
 h.rows.set(web.ANALYTICS_CONSENT_KEY,'granted');
 h.window.location.hash='#access_token=fixture';
 cleanup=runEffect();assert.equal(scripts.length,0);
 h.window.location.hash='';h.listeners.hashchange();cleanup();
 assert.equal(scripts[0].id,'gtm-script');
 assert.equal(scripts[0].referrerPolicy,'no-referrer');
 assert.deepEqual([...consentCommands(h)],[['default','denied'],['update','granted']]);
 assert.equal(h.window.dataLayer[2].event,'gtm.js');
 for(const path of ['/auth','/auth/reset-password','/privacy-request/confirm','/admin','/','/']){
  h.window.location.pathname=path;runEffect()();
 }
 assert.equal(scripts.length,1);
 assert.deepEqual([...consentCommands(h)],[['default','denied'],['update','granted'],['update','denied'],['update','granted']]);
 assert.equal(h.window.dataLayer.filter(entry=>entry.event==='gtm.js').length,1);
 assert.equal(h.window.reloaded,undefined,'do not interrupt an active form for a grant');
 assert.equal(h.calls.length,0);
});
test('a session restored on an auth callback waits for a clean page, logout retires the pending owner',async()=>{
 const h=browser(),web=h.boot();
 h.rows.set(web.ANALYTICS_CONSENT_KEY,'granted');web.initAnalytics(true);await settleBrowser();
 web.rememberRegistration({id:owner,identities:[{}]});
 h.window.location.pathname='/auth/callback';
 web.identifyAnalyticsUser(owner);await settleBrowser();
 assert.equal(h.registrations().length,0);
 h.window.location.pathname='/';h.offline=true;web.initAnalytics();await settleBrowser();
 assert.equal(h.registrations().length,1);
 web.resetAnalyticsUser();web.identifyAnalyticsUser(owner);await settleBrowser();
 assert.equal(h.registrations().length,1);
});
test('campaigns allow attribution but reject sensitive, malformed and nested values',()=>{
 const h=browser(),web=h.boot();
 for(const value of ['fixture%40example.invalid','%3Fcode%3Dfixture','%2540','bad%','%FF','%0A','https%3A%2F%2Fexample.invalid','example.invalid','127.0.0.1','aabbccdd-1234-4567-8123-0123456789ab','access_token-fixture','Bearer+fixture','api_key_fixture','password%3Dfixture','sk_live_12345678901234567890']){
  for(const key of ['source','campaign']){
   h.window.location.search='?utm_'+key+'='+value;
   assert.equal(web.analyticsPageAllowed(),false,value);
  }
 }
 for(const search of ['?utm_source=Newsletter&utm_medium=email&utm_campaign=Winter+2026','?utm_content=hero_v1.2&utm_term=dad%20health','?utm_campaign=caf%C3%A9']){
  h.window.location.search=search;
  assert.equal(web.analyticsPageAllowed(),true,search);
 }
});
test('already started GTM does not bypass application event filtering during navigation or back',async()=>{
 const h=browser(),web=h.boot();
 h.rows.set(web.ANALYTICS_CONSENT_KEY,'granted');web.initAnalytics(true);await settleBrowser();
 h.window.dataLayer=[{event:'gtm.js'}];
 const before=h.calls.length;
 for(const url of [{pathname:'/auth'},{pathname:'/auth/reset-password'},{pathname:'/privacy-request/confirm'},{pathname:'/admin/users'},{pathname:'/%61dmin'},{search:'?code=fixture'},{hash:'#access_token%3Dfixture'},{search:'?utm_campaign=%3Fcode%3Dfixture'}]){
  Object.assign(h.window.location,{pathname:'/',search:'',hash:''},url);
  web.trackEvent('app_opened');web.initAnalytics();await settleBrowser();
  assert.equal(h.calls.length,before,JSON.stringify(url));
 }
 Object.assign(h.window.location,{pathname:'/',search:'?utm_source=Newsletter',hash:'#features'});
 for(const key of ['url','page_location','referrer','page_referrer','fragment'])web.trackEvent('$pageview',{[key]:'https://fixture.invalid/?code=fixture#secret'});
 web.initAnalytics();web.initAnalytics();web.trackEvent('app_opened');await settleBrowser();
 assert.equal(h.calls.length,before+1);
 assert.equal(h.calls.at(-1).event.event,'app_opened');
 assert.deepEqual(h.calls.at(-1).event.properties,{});
 assert.equal(h.window.dataLayer.length,3);
 assert.equal(h.window.dataLayer[0].event,'gtm.js');
 assert.deepEqual(consentCommands(h),[['update','denied'],['update','granted']]);
 web.withdrawAnalyticsConsent();
 web.trackEvent('app_opened');await settleBrowser();
 assert.equal(h.calls.filter(c=>c.event?.event==='app_opened').length,1);
 assert.equal(h.window.dataLayer.at(-1).event,'analytics_consent_withdrawn');
});
