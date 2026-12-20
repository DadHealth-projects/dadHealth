import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

// Run the actual TypeScript modules with Node's native type stripping. Only
// external services, DB transport and PDF/email I/O are fixtures. No credentials.
const source = process.env.PRIVACY_EXPORT_BENCH_SOURCE
  ? pathToFileURL(resolve(process.env.PRIVACY_EXPORT_BENCH_SOURCE) + '/').href
  : new URL('../src/lib/privacy/', import.meta.url).href;
const fixture = '__dadhealthPrivacyExportFixture';
const mock = code => 'data:text/javascript,' + encodeURIComponent(code);
const mocks = {
  './auth': mock('export class PrivacyError extends Error { constructor(code) {super(code); this.code=code;} }'),
  './operations': mock('export const checkpoint=(admin,op,patch)=>admin.checkpoint(op,patch);'),
  './deletion': mock(`export const processDeletion=(...args)=>globalThis.${fixture}.processDeletion(...args);`),
  './export-pdf': mock(`export const PDF_PRESENTATION_VERSION=3; export class PdfRenderDeadlineError extends Error {} export const renderExportPdf=(...args)=>globalThis.${fixture}.renderExportPdf(...args);`),
  '@/lib/email/resend': mock(`export const sendEmail=(...args)=>globalThis.${fixture}.sendEmail(...args);`),
};
const hooks = registerHooks({resolve(specifier, context, nextResolve) {
  if (context.parentURL?.startsWith(source)) {
    if (specifier==='./export' && context.parentURL.endsWith('/worker.ts')) return {shortCircuit:true,url:mock(`export const processExport=(...args)=>globalThis.${fixture}.processExport(...args);`)};
    if (specifier in mocks) return {shortCircuit:true,url:mocks[specifier]};
    if (['./posthog-export-reader','./export-analytics','./export-catalogue'].includes(specifier)) return {shortCircuit:true,url:new URL(specifier+'.ts',context.parentURL).href};
  }
  return nextResolve(specifier,context);
}});
const {captureRemoteAnalytics}=await import(new URL('export-analytics.ts',source));
const {readPosthogExportPage}=await import(new URL('posthog-export-reader.ts',source));
const {runPrivacyWorker}=await import(new URL('worker.ts',source));
const isBaseline=Boolean(process.env.PRIVACY_EXPORT_BENCH_SOURCE);
const {processExport}=await import(new URL('export.ts',source));
const {PdfRenderDeadlineError}=await import(mocks['./export-pdf']);
hooks.deregister();

const owner='11111111-1111-4111-8111-111111111111';
const uid=n=>`33333333-3333-4333-8333-${String(n).padStart(12,'0')}`;
const cutoff='2026-12-19T11:20:06.000Z';
const clone=value=>JSON.parse(JSON.stringify(value));
Object.assign(process.env,{POSTHOG_OWNER_SQL_EXPORTS_VERIFIED:'true',ANALYTICS_POSTHOG_API_HOST:'https://eu.posthog.com',POSTHOG_PROJECT_ID:'145008',POSTHOG_API_KEY:'fixture-not-a-key',POSTHOG_EXPORT_DOWNLOAD_HOSTS:'fixture-storage.invalid',PRIVACY_PUBLIC_ORIGIN:'https://fixture.invalid',ANALYTICS_REMOTE_EXPORT_ENABLED:'false'});

function harness(legacy=1200,primary=800,{pendingPolls=1,filesPerRun=1}={}) {
  const op={id:uid(9000),user_id:owner,lease_token:uid(9001),attempts:6,checkpoint:{remoteAnalyticsExport:1},handoff_at:null,kind:'export'};
  const start={phase:'profiles',project:'162656',cutoff,startedAt:cutoff};
  const h={state:{owner,revision:0,state:start,ready:false},stored:new Map(),jobs:new Map(),files:new Map(),saves:0,creates:0,polls:0,downloads:0,requests:0,checks:[],turns:0,dbCalls:0,stageBatches:[],profileCalls:0,failAfterCount:null,failJob:null,rebuilds:0};
  const rows=Object.fromEntries([['162656',legacy],['145008',primary]].map(([project,n])=>[project,Array.from({length:n},(_,i)=>({id:uid(i+1),event:'fixture',timestamp:cutoff,distinct_id:owner,properties:{text:'fixture é',nullable:null,project}}))]));
  const admin={checkpoint:async(_op,patch)=>{h.checks.push(clone(patch));},rpc:async(name,args)=>{
    h.dbCalls++; assert.equal(args.p_id,op.id);assert.equal(args.p_lease,op.lease_token);
    const s=h.state;
    if(name==='begin_account_export_analytics')return {data:clone(s)};
    if(name==='save_account_export_analytics'){
      assert.equal(args.p_revision,s.revision);assert.equal(args.p_state.project,s.state.project);assert.equal(args.p_state.cutoff,cutoff);
      assert.ok(args.p_records.length<=100,'the real RPC rejects more than 100 records');
      h.saves++;
      if(args.p_records.length)h.stageBatches.push(args.p_records.length);
      for(const record of args.p_records){const key=`${s.state.project}:${record.id}`;assert.ok(!h.stored.has(key),'unexpected duplicate staging');h.stored.set(key,clone(record));}
      s.state=clone(args.p_state);s.revision++;
      if(h.failAfterCount!==null && s.state.count>=h.failAfterCount){h.failAfterCount=null;throw Error('lost committed DB response');}
      return {data:{revision:s.revision}};
    }
    if(name==='restart_account_export_analytics'){
      assert.equal(args.p_revision,s.revision);
      assert.ok((s.state.rebuilds??0)<2);
      for(const key of h.stored.keys())if(key.startsWith(s.state.project+':'))h.stored.delete(key);
      s.state={...start,project:s.state.project,completedLegacy:s.state.completedLegacy,rebuilds:(s.state.rebuilds??0)+1};s.revision++;h.rebuilds++;
      return {data:{revision:s.revision,state:clone(s.state)}};
    }
    assert.equal(s.state.phase,'complete');assert.equal(s.state.count,s.state.verifyCount);assert.equal(s.state.hash,s.state.verifyHash);
    if(name==='advance_account_export_analytics_project'){
      assert.equal(s.state.project,'162656');assert.equal(args.p_revision,s.revision);assert.equal(s.state.count,legacy);
      s.state={...start,project:'145008',completedLegacy:{count:s.state.count,profiles:s.state.profiles,aliases:s.state.aliases},rebuilds:0};s.revision++;
      return {data:{revision:s.revision,state:clone(s.state)}};
    }
    assert.equal(name,'finish_account_export_analytics');assert.equal(s.state.project,'145008');assert.equal(s.state.count,primary);assert.equal(s.state.completedLegacy.count,legacy);
    assert.equal(h.stored.size,legacy+primary);s.ready=true;return {data:true};
  }};
  const transport=async(url,init)=>{
    h.requests++;
    const parsed=new URL(url);
    if(parsed.hostname==='fixture-storage.invalid'){
      assert.equal(init.headers,undefined);assert.equal(init.redirect,'error');h.downloads++;
      const file=h.files.get(parsed.pathname.slice(1));assert.ok(file);return new Response(file.map(r=>JSON.stringify(r)).join('\n'));
    }
    assert.equal(parsed.origin,'https://eu.posthog.com');assert.equal(init.headers.Authorization,'Bearer fixture-not-a-key');assert.ok(!url.includes('/query/'));
    const project=parsed.pathname.split('/')[3];assert.ok(project in rows);
    if(parsed.pathname.includes('/persons/')){h.profileCalls++;assert.equal(parsed.searchParams.get('distinct_id'),owner);return Response.json({results:[],next:null});}
    if(init.method==='POST'){
      const body=JSON.parse(init.body),query=body.hogql_query;
      assert.equal(body.model,'hogql');assert.equal(body.file.format,'JSONLines');assert.match(query,/SELECT toString\(uuid\) AS id/);assert.ok(query.includes(`distinct_id IN ('${owner}')`));assert.ok(query.includes(cutoff));
      const limit=Number(query.match(/LIMIT (\d+)$/)[1]),cursor=query.match(/toString\(uuid\) > '([^']+)'/)?.[1];
      const selected=rows[project].filter(row=>!cursor||row.id>cursor).slice(0,limit);const id=uid(10000+ ++h.creates),files=[];
      const stride=Math.max(1,Math.ceil(selected.length/filesPerRun));
      for(let i=0;i<selected.length;i+=stride){const file=uid(20000+h.files.size);h.files.set(file,selected.slice(i,i+stride));files.push(file);}
      h.jobs.set(id,{id,project,limit,cursor,files,polls:0});return Response.json({id},{status:202});
    }
    const segments=parsed.pathname.split('/').filter(Boolean),job=h.jobs.get(segments[4]);assert.ok(job);assert.equal(job.project,project);
    if(segments[5]==='download'){const file=segments[6];assert.ok(job.files.includes(file));return new Response(null,{status:302,headers:{location:`https://fixture-storage.invalid/${file}`}});}
    h.polls++;job.polls++;
    if(h.failJob===job.id){h.failJob=null;return Response.json({status:'Failed'});}
    return Response.json(job.polls<=pendingPolls?{status:'Running'}:{status:'Completed',files:job.files});
  };
  h.run=async(options)=>{h.turns++;return captureRemoteAnalytics(admin,op,transport,undefined,options);};
  h.untilReady=async()=>{while(!await h.run())assert.ok(h.turns<300,'export stalled');};
  h.op=op;h.admin=admin;h.transport=transport;h.rows=rows;
  return h;
}

test('dual-project file-export benchmark: full event and profile verification, same records',async()=>{
  const h=harness();await h.untilReady();
  assert.equal(h.stored.size,2000);assert.equal(h.state.state.completedLegacy.count,1200);assert.equal(h.state.state.count,800);
  assert.equal(h.rebuilds,0);assert.equal(h.profileCalls,4);
  assert.ok(h.checks.every(p=>p.attempts===5));
  console.log('EXPORT_BENCHMARK',JSON.stringify({implementation:isBaseline?'uploaded baseline':'candidate',turns:h.turns,providerCreates:h.creates,providerPolls:h.polls,providerDownloads:h.downloads,providerRequests:h.requests,dbRpcCalls:h.dbCalls,checkpointSaves:h.saves,requeues:h.checks.length,records:h.stored.size}));
  if(!isBaseline){assert.equal(h.creates,10);assert.ok(h.turns<=12);assert.equal(h.state.state.providerRun,undefined);assert.ok(h.checks.every(p=>p.failure_code===null));}
});

if(!isBaseline){
 test('immediately complete jobs run through status, multiple files and both projects in one turn',async()=>{
  const h=harness(250,220,{pendingPolls:0,filesPerRun:2});assert.equal(await h.run(),true);
  assert.equal(h.creates,4);assert.equal(h.downloads,8);assert.equal(h.stored.size,470);
  assert.equal(h.state.state.providerRun,undefined);assert.equal(h.checks.length,0);
 });
 test('existing 101-row provider job and committed cursor resume without rebuild or replacement',async()=>{
  const h=harness(625,3);while(h.state.state.count!==100||!h.state.state.providerRun){assert.equal(await h.run({pageLimit:101}),false);assert.ok(h.turns<10);}
  delete h.state.state.eventLimit;const oldRun=h.state.state.providerRun.id,oldJob=h.jobs.get(oldRun),cursor=h.state.state.cursor;
  assert.equal(oldJob.limit,101);assert.equal(oldJob.cursor,cursor);const oldPolls=oldJob.polls;
  await h.untilReady();assert.ok(oldJob.polls>oldPolls);assert.equal(h.rebuilds,0);assert.equal(h.stored.size,628);
  assert.ok([...h.jobs.values()].some(j=>j.limit===501));
 });
 test('a five-attempt export at 4000 committed legacy records resumes without restarting and fully verifies both projects',async()=>{
  const h=harness(5300,1200);
  while(h.state.state.count!==4000||!h.state.state.providerRun){
    assert.equal(await h.run(),false);assert.ok(h.turns<25);
  }
  const savedCursor=h.state.state.cursor,completed=new Map(h.stored);
  const job=h.state.state.providerRun.id;
  assert.equal(savedCursor,uid(4000));assert.equal(h.state.ready,false);
  await h.untilReady();
  assert.equal(h.state.ready,true);assert.equal(h.rebuilds,0);assert.equal(h.stored.size,6500);
  assert.equal(h.state.state.completedLegacy.count,5300);assert.equal(h.state.state.verifyCount,1200);
  assert.ok(h.jobs.get(job).polls>1);
  for(const [key,value] of completed)assert.deepEqual(h.stored.get(key),value);
  assert.ok(h.checks.every(p=>p.attempts===5&&p.failure_code===null));
 });
 test('lost acknowledgement after 200 committed rows resumes using last committed cursor, not a new whole capture',async()=>{
  const h=harness(620,3,{pendingPolls:0});h.failAfterCount=200;await assert.rejects(h.run(),/lost committed DB response/);
  assert.equal(h.state.state.count,200);assert.equal(h.state.state.cursor,uid(200));assert.equal(h.state.state.providerRun,undefined);
  await h.untilReady();assert.equal(h.stored.size,623);assert.equal(h.rebuilds,0);assert.ok([...h.jobs.values()].some(j=>j.cursor===uid(200)));
 });
 test('verification still rebuilds on changed events with larger provider pages',async()=>{
  const h=harness(600,2,{pendingPolls:0});assert.equal(await h.run({maxSteps:3}),false);assert.equal(h.state.state.phase,'verify');
  h.rows['162656'][150].properties.text='changed after initial capture';
  await h.untilReady();assert.equal(h.rebuilds,1);assert.equal(h.stored.size,602);
  assert.equal(h.stored.get('162656:'+uid(151)).properties.text,'changed after initial capture');
 });
 test('unverified owner row is rejected before any chunk can be staged',async()=>{
  const h=harness(350,2,{pendingPolls:0});h.rows['162656'][180].distinct_id='foreign-owner';
  await assert.rejects(h.run(),e=>e.code==='analytics_export_invalid');assert.equal(h.stored.size,0);assert.equal(h.state.ready,false);
 });
 test('deadline at an intermediate staging chunk resumes from last committed cursor',async()=>{
  const h=harness(620,2,{pendingPolls:0});const realNow=Date.now;let clock=realNow();Date.now=()=>clock;
  const original=h.admin.rpc;
  h.admin.rpc=async(name,args)=>{const r=await original(name,args);if(name==='save_account_export_analytics'&&args.p_records.length&&args.p_state.count===100)clock+=44_000;return r;};
  try{
    assert.equal(await h.run({deadline:clock+45_000}),false);assert.equal(h.stored.size,100);assert.equal(h.state.state.cursor,uid(100));
    assert.equal(h.state.state.providerRun,undefined);assert.equal(h.checks.at(-1).attempts,5);
    h.admin.rpc=original;await h.untilReady();assert.equal(h.stored.size,622);assert.ok([...h.jobs.values()].some(j=>j.cursor===uid(100)));
  }finally{Date.now=realNow;}
 });
 test('terminal failed provider job is durably invalidated before bounded worker retry',async()=>{
  const h=harness(3,2);assert.equal(await h.run(),false);const run=h.state.state.providerRun.id;h.failJob=run;
  await assert.rejects(h.run(),e=>e.code==='analytics_export_provider_unavailable');assert.equal(h.state.state.providerRun.id,'');assert.equal(h.state.state.providerRun.pageSize,101);
  assert.equal(h.state.state.count,0);await h.untilReady();assert.equal(h.stored.size,5);assert.equal(h.rebuilds,0);
 });
 test('deadline after status-ready persists file references and resumes without failed attempt or replacement',async()=>{
  const h=harness(5,2,{pendingPolls:0});const originalNow=Date.now;let clock=originalNow();Date.now=()=>clock;
  try{
    const transport=async(url,init)=>{const r=await h.transport(url,init);if(url.includes('/file_download_batch_exports/')&&init.method==='GET'&&!url.includes('/download/'))clock+=30_000;return r;};
    assert.equal(await captureRemoteAnalytics(h.admin,h.op,transport,undefined,{deadline:clock+45_000}),false);
    assert.ok(h.state.state.providerRun.files.length);assert.equal(h.downloads,0);assert.equal(h.checks.at(-1).attempts,5);assert.equal(h.creates,1);
    await h.untilReady();assert.equal(h.stored.size,7);assert.equal(h.creates,4);
  }finally{Date.now=originalNow;}
 });
 test('large provider file shrinks same cursor and carries the smaller safe page limit',async()=>{
  const input={aliases:[owner],cutoff,limit:501,pass:'events:0'};let saved;let creates=0;
  const transport=async(url,init)=>{
    if(init.method==='POST'){creates++;assert.match(JSON.parse(init.body).hogql_query,creates===1?/LIMIT 501$/:/LIMIT 250$/);return Response.json({id:uid(creates)});}
    if(url.includes('/download/'))return new Response(null,{status:302,headers:{location:'https://fixture-storage.invalid/1'}});
    if(url.startsWith('https://fixture-storage.invalid'))return new Response(creates===1?' '.repeat(17*1024*1024):JSON.stringify({id:uid(8),event:'fixture',timestamp:cutoff,distinct_id:owner,properties:null}));
    return Response.json({status:'Completed',files:[uid(9)]});
  };
  const run=()=>readPosthogExportPage(input,saved,async next=>saved=clone(next),transport);
  assert.equal(await run(),null);assert.equal(saved.id,'');assert.equal(saved.pageSize,250);
  const result=await run();assert.equal(result.results.length,1);assert.equal(result.nextLimit,250);
 });
 test('worker starts both exclusively claimed operations without head-of-line blocking',async()=>{
  let release;const gate=new Promise(r=>release=r),started=[];
  globalThis[fixture]={processExport:async(_admin,op,deadline)=>{assert.ok(deadline>Date.now());started.push(op.id);await gate;},processDeletion:async(_admin,op)=>{started.push(op.id);}};
  const admin={rpc:async name=>name==='claim_account_privacy_operations'?{data:[{kind:'export',id:'slow'},{kind:'delete',id:'other'}]}:{data:null}};
  const run=runPrivacyWorker(admin);try{await new Promise(r=>setImmediate(r));assert.deepEqual(started,['slow','other']);}finally{release();}
  assert.deepEqual(await run,{processed:2,deferred:0});
 });
 function emailHarness(){
  const payload={formatVersion:1,generatedAt:cutoff,fieldExplanations:{null:'No value'},sections:{journal_entries:[]}},calls=[],sent=[],patches=[];
  const op={id:uid(901),user_id:owner,lease_token:uid(902),attempts:6,checkpoint:{},handoff_at:null};
  const admin={rpc:async name=>{calls.push(name);return {data:name==='capture_account_export'?true:name==='read_account_export_chunk'?{bytes:100,expiresAt:cutoff}:name==='authorize_account_export_send'?{destination:'fixture@example.invalid'}:true};},from:()=>({select:()=>({eq:()=>({single:async()=>({data:{payload}})})})}),checkpoint:async(_op,patch)=>{patches.push(patch);}};
  globalThis[fixture]={sendEmail:async email=>{sent.push(email);return {id:'fixture-message'};},renderExportPdf:async()=>{throw new PdfRenderDeadlineError('fixture budget');}};
  return {op,admin,calls,sent,patches};
 }
 test('too little remaining worker time releases ready export before metadata or send',async()=>{
  const h=emailHarness();await processExport(h.admin,h.op,Date.now()+20_000);assert.deepEqual(h.calls,['capture_account_export']);assert.equal(h.sent.length,0);assert.equal(h.patches[0].attempts,5);
 });
 test('PDF attachment timeout never sends a redirect email',async()=>{
  const h=emailHarness();
  await assert.rejects(processExport(h.admin,h.op),
    e=>e.code==='export_pdf_budget_exceeded');
  assert.equal(h.sent.length,0);
  assert.equal(h.op.checkpoint.exportPresentation,undefined);
  assert.ok(!h.calls.includes('authorize_account_export_send'));
 });
 test('late attachment preparation uses bounded retry without sending a redirect email',async()=>{
  const h=emailHarness();
  const realNow=Date.now;
  let clock=realNow();
  Date.now=()=>clock;
  let disposed=false;
  globalThis[fixture].renderExportPdf=async()=>{
    clock+=25_000;
    return {bytes:5_000_000,path:'must-not-read',
      dispose:async()=>{disposed=true;}};
  };
  try {
    await assert.rejects(processExport(h.admin,h.op,clock+50_000),
      e=>e.code==='export_preparation_deadline_exceeded');
    assert.ok(disposed);
    assert.equal(h.sent.length,0);
    assert.equal(h.op.checkpoint.exportPresentation,undefined);
    assert.equal(h.patches.length,0);
    assert.equal(h.op.attempts,6);
    assert.ok(!h.calls.includes('authorize_account_export_send'));
  } finally {Date.now=realNow;}
 });
 test('oversized new export never sends download links',async()=>{
  const h=emailHarness();let disposed=false;
  globalThis[fixture].renderExportPdf=async()=>({
    bytes:5_000_000,
    path:'must-not-read-oversized-pdf',
    dispose:async()=>{disposed=true;}
  });
  await assert.rejects(processExport(h.admin,h.op),
    e=>e.code==='export_attachment_budget_exceeded');
  assert.ok(disposed);
  assert.equal(h.sent.length,0);
  assert.equal(h.op.checkpoint.exportPresentation,undefined);
  assert.ok(!h.calls.includes('authorize_account_export_send'));
 });
 test('existing handed-off version 2 link preserves exact saved email on retry',async()=>{
  const h=emailHarness();h.op.handoff_at=new Date().toISOString();h.op.checkpoint.exportPresentation={version:2,mode:'link',html:'original link',hashes:[]};
  await processExport(h.admin,h.op);assert.equal(h.sent[0].html,'original link');assert.equal(h.sent[0].attachments,undefined);
 });
 test('saved attachment presentation is never silently changed to a link on retry',async()=>{
  const h=emailHarness();h.op.checkpoint.exportPresentation={version:2,mode:'attachments',hashes:['fixture'],html:'original'};h.op.handoff_at=new Date().toISOString();
  await assert.rejects(processExport(h.admin,h.op),e=>e.code==='export_pdf_budget_exceeded');assert.equal(h.sent.length,0);assert.ok(!h.calls.includes('authorize_account_export_send'));
 });
}
