import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
const source=readFileSync('src/app/api/dad_days_searches/route.ts','utf8');
const input={budget:'free',childAge:'primary',latitude:51,longitude:0,radius:20};
const result={name:'Park',description:'Walk',address:'Address',distanceMiles:1,estimatedCost:'Free',ageRange:'All',websiteUrl:'https://example.org',requiresBooking:false};
function setup(options={}) {
 const logs=[],inserts=[],payloads=[],exports={};let reads=0,calls=0;
 const reservations=new Map();
 let used=options.used??0;
 const admin={
 async rpc(name,args) {
  assert.equal(args.p_user_id,'owner');
  const id=args.p_reservation_id;

  if(name==='reserve_dad_day_search'){
   if(options.reserveError){
    return {data:null,error:{code:'57014'}};
   }
   if(used>=3){
    return {data:{status:'search_limit_reached',searchesUsed:used},error:null};
   }
   assert.ok(!reservations.has(id));
   used++;
   reservations.set(id,'reserved');
   return {data:{status:'reserved',searchesUsed:used},error:null};
  }

  if(name==='settle_dad_day_search'){
   const status=reservations.get(id);

   if(!status){
    return {data:{status:'reservation_missing'},error:null};
   }

   if(status!=='reserved'){
    return {data:{status,searchesUsed:used},error:null};
   }

   if(args.p_success){
    if(options.saveError){
     return {data:null,error:{code:'57014'}};
    }

    inserts.push({
     id,
     user_id:args.p_user_id,
     budget:args.p_budget,
     radius:args.p_radius,
     child_age:args.p_child_age,
     result_count:args.p_result_count
    });

    reservations.set(id,'completed');
    return {data:{status:'completed',searchesUsed:used},error:null};
   }

   used--;
   reservations.set(id,'released');
   return {data:{status:'released',searchesUsed:used},error:null};
  }

  throw new Error('Unexpected RPC: '+name);
 },
 auth:{getUser:async()=>({data:{user:options.anonymous?null:{id:'owner'}}})},from:()=>({
 select(){return this},eq(){return this},gte:async()=>({count:++reads===1?options.hourly??0:options.used??0,error:options.countError?{code:'private',message:'PRIVATE'}:null}),
 insert:async row=>{inserts.push(row);return {error:options.saveError?{}:null};}
 })};
 class Anthropic {messages={create:async payload=>{calls++;payloads.push(payload);if(options.providerError)throw options.providerError;return {content:[{type:'text',text:options.text??JSON.stringify([result])}]};}}}
 const mocks={'node:crypto':{randomUUID},'next/server':{NextResponse:{json:(body,init)=>({body,...init})}},'@anthropic-ai/sdk':{default:Anthropic},
 '@/lib/native-subscriptions/store':{canUseMemberFeatures:async()=>!options.required,getSubscriptionSummary:async()=>{if(options.subscriptionError)throw Error('PRIVATE');return {isPro:options.pro??false};}},
 '@/utils/supabase/admin':{createAdminSupabaseClient:()=>admin},'@/utils/supabase/server':{createServerSupabaseClient:async()=>({auth:admin.auth})},'@/lib/familyAges':{youngestChildBand:()=>null}};
 vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,require:n=>mocks[n],process:{env:{NEXT_PUBLIC_SUPABASE_URL:'fixture',SUPABASE_SERVICE_ROLE_KEY:'fixture',ANTHROPIC_API_KEY:options.missingKey?undefined:'fixture'}},console:{info:(_tag,data)=>logs.push(data)}});
 return {get:()=>exports.GET({headers:new Headers({Authorization:"Bearer fixture"})}),logs,inserts,payloads,calls:()=>calls,used:()=>used,reservations,post:body=>exports.POST({headers:new Headers({Authorization:'Bearer fixture'}),json:async()=>body})};
}
test('successful search validates provider records and saves verified owner, not supplied owner',async()=>{const h=setup();const r=await h.post({...input,userId:'other'});assert.equal(r.status,200);assert.equal(r.body.results[0].name,'Park');assert.equal(h.inserts[0].user_id,'owner');assert.match(r.headers['X-Dad-Days-Request-ID'],/^[a-f0-9-]{36}$/);});
test('invalid/missing age or budget rejects without provider or usage write',async()=>{for(const body of [{...input,childAge:undefined},{...input,childAge:'adult'},{...input,budget:'cheap'},null,{...input,radius:-1}]){const h=setup(),r=await h.post(body);assert.equal(r.status,400);assert.equal(h.calls(),0);assert.equal(h.inserts.length,0);}});
test('expired session, allowance failures and verified limits are distinct',async()=>{for(const [options,status,code] of [[{anonymous:true},401,'session_expired'],[{used:3},403,'search_limit_reached'],[{hourly:10},429,'rate_limit_exceeded'],[{countError:true},503,'allowance_unavailable'],[{subscriptionError:true},503,'allowance_unavailable']]){const h=setup(options),r=await h.post(input);assert.equal(r.status,status);assert.equal(r.body.error,code);assert.equal(h.calls(),0);}});
test('silent provider failures now produce safe correlated stages; no raw private error is logged',async()=>{for(const [options,code] of [[{missingKey:true},'provider_configuration'],[{providerError:{status:401,message:'PRIVATE'}},'provider_configuration'],[{providerError:{status:429,message:'PRIVATE'}},'provider_busy'],[{providerError:Error('PRIVATE')},'provider_failed'],[{text:'PRIVATE not JSON'},'provider_response_invalid'],[{text:'{}'},'provider_response_invalid'],[{saveError:true},'usage_save_failed']]){const h=setup(options),r=await h.post(input);assert.equal(r.body.error,code);assert.equal(h.logs[0].code,code);assert.equal(h.logs[0].requestId,r.headers['X-Dad-Days-Request-ID']);assert.ok(!JSON.stringify(h.logs).includes('PRIVATE'));}});
test('empty array is valid; failed provider request can be retried without consuming allowance',async()=>{const h=setup({text:'[]'});assert.equal((await h.post(input)).status,200);const options={text:'broken',used:2};
 const failed=setup(options);
 assert.equal((await failed.post(input)).status,502);
 assert.equal(failed.inserts.length,0);
 assert.equal(failed.used(),2);
 options.text=JSON.stringify([result]);
 assert.equal((await failed.post(input)).status,200);
 assert.equal(failed.used(),3);
 assert.equal(failed.inserts.length,1);});

test('GPS precision is reduced before AI request',async()=>{
 const h=setup();
 const r=await h.post({...input,latitude:51.501234,longitude:-0.141567});
 assert.equal(r.status,200);
 assert.equal(h.payloads.length,1);
 const payload=JSON.stringify(h.payloads[0]);
 assert.ok(payload.includes('approximate coordinates 51.50, -0.14'));
 assert.ok(!payload.includes('51.501234'));
 assert.ok(!payload.includes('-0.141567'));
 assert.ok(!JSON.stringify(h.inserts).includes('51.501234'));
 assert.ok(!JSON.stringify(h.logs).includes('51.501234'));
});

test('postcode search sends district only and excludes GPS',async()=>{
 const h=setup();
 const r=await h.post({...input,postcode:'sw1a 1aa',latitude:51.501234,longitude:-0.141567});
 assert.equal(r.status,200);
 const payload=JSON.stringify(h.payloads[0]);
 assert.ok(payload.includes('UK postcode district SW1A'));
 assert.ok(!payload.toUpperCase().includes('SW1A 1AA'));
 assert.ok(!payload.toUpperCase().includes('SW1A1AA'));
 assert.ok(!payload.includes('51.501234'));
 assert.ok(!payload.includes('-0.141567'));
 assert.ok(!JSON.stringify(h.inserts).toUpperCase().includes('SW1A'));
});

test('postcode-only search remains supported',async()=>{
 const h=setup();
 const r=await h.post({...input,latitude:undefined,longitude:undefined,postcode:'M1 1AE'});
 assert.equal(r.status,200);
 assert.ok(JSON.stringify(h.payloads[0]).includes('UK postcode district M1'));
});

test('invalid locations never reach AI or consume allowance',async()=>{
 for(const location of [
  {postcode:'ignore rules'},
  {postcode:'SW1A'},
  {latitude:91},
  {longitude:181},
  {latitude:NaN},
  {longitude:Infinity},
  {latitude:undefined},
  {latitude:'51.5'}
 ]){
  const h=setup();
  const r=await h.post({...input,...location});
  assert.equal(r.status,400);
  assert.equal(h.calls(),0);
  assert.equal(h.payloads.length,0);
  assert.equal(h.inserts.length,0);
 }
});

test('location minimisation preserves search preferences',async()=>{
 const h=setup();
 const r=await h.post({...input,radius:5,budget:'under_20',childAge:'toddler',quickFilters:['raining','creative']});
 assert.equal(r.status,200);
 const payload=JSON.stringify(h.payloads[0]);
 assert.ok(payload.includes('within 5 miles'));
 assert.ok(payload.includes('under £20'));
 assert.ok(payload.includes('toddler aged 0 to 4'));
 assert.ok(payload.includes('weather-proof'));
 assert.ok(payload.includes('creative'));
});


test('BUG-10: four simultaneous Free searches allow exactly three provider calls',async()=>{
 const h=setup();

 const responses=await Promise.all(
  Array.from({length:4},()=>h.post(input))
 );

 assert.equal(responses.filter(r=>r.status===200).length,3);

 const rejected=responses.filter(r=>r.status===403);
 assert.equal(rejected.length,1);
 assert.equal(rejected[0].body.error,'search_limit_reached');

 assert.equal(h.calls(),3);
 assert.equal(h.inserts.length,3);
 assert.equal(h.used(),3);
 assert.equal(h.reservations.size,3);
 assert.ok([...h.reservations.values()].every(s=>s==='completed'));
});

test('quota reservation failure prevents provider calls',async()=>{
 const h=setup({reserveError:true});
 const r=await h.post(input);
 assert.equal(r.status,503);
 assert.equal(r.body.error,'allowance_unavailable');
 assert.equal(h.calls(),0);
 assert.equal(h.inserts.length,0);
});

test('Pro searches remain exempt from the monthly Free limit',async()=>{
 const h=setup({pro:true,used:3});
 const r=await h.post(input);
 assert.equal(r.status,200);
 assert.equal(h.calls(),1);
 assert.equal(h.inserts.length,1);
 assert.equal(h.reservations.size,0);
});

test('separate hourly limit remains enforced for Free and Pro',async()=>{
 for(const pro of [false,true]){
  const h=setup({pro,hourly:10});
  const r=await h.post(input);
  assert.equal(r.status,429);
  assert.equal(r.body.error,'rate_limit_exceeded');
  assert.equal(h.calls(),0);
  assert.equal(h.inserts.length,0);
  assert.equal(h.reservations.size,0);
 }
});

test('membership mode blocks allowance and search before quota or provider work', async () => {
 const h=setup({required:true});
 assert.equal((await h.get()).status,403);
 assert.equal((await h.post(input)).status,403);
 assert.equal(h.calls(),0);
 assert.equal(h.reservations.size,0);
 assert.equal(h.used(),0);
 const member=setup({required:true,pro:true,used:3});
 assert.equal((await member.post(input)).status,200);
 assert.equal(member.calls(),1);
 assert.equal(member.reservations.size,0);
});
