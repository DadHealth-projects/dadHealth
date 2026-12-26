import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import ts from 'typescript';

const env = { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64:Buffer.from('{}').toString('base64'),
  GOOGLE_PLAY_PRO_PRODUCT_ID:'membership', GOOGLE_PLAY_PRO_MONTHLY_BASE_PLAN_ID:'monthly',
  GOOGLE_PLAY_PRO_ANNUAL_BASE_PLAN_ID:'annual', GOOGLE_PLAY_PRO_MONTHLY_TRIAL_OFFER_ID:'monthly-free-trial',
  GOOGLE_PLAY_PRO_ANNUAL_TRIAL_OFFER_ID:'annual-free-trial' };
function load(path, mocks = {}) {
  const exports = {};
  const source = readFileSync('src/'+path+'.ts','utf8');
  vm.runInNewContext(ts.transpile(source,{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}),
    {exports,process:{env},Buffer,require:key=>{assert.ok(key in mocks,key);return mocks[key];}});
  return exports;
}
const config = load('lib/native-subscriptions/config');
const google = load('lib/native-subscriptions/google',{'./config':config,'../analytics/provider-evidence':{},'node:crypto':{},'google-auth-library':{}});
const end='2099-01-01T00:00:00Z';
const item=(plan='monthly')=>({productId:'membership',expiryTime:end,offerDetails:{basePlanId:plan,offerId:plan+'-free-trial'},offerPhase:{freeTrial:{}}});
const purchase=(state='ACTIVE',...items)=>({subscriptionState:'SUBSCRIPTION_STATE_'+state,lineItems:items.length?items:[item()],
  startTime:'2026-01-01T00:00:00Z',acknowledgementState:'ACKNOWLEDGEMENT_STATE_PENDING',
  externalAccountIdentifiers:{obfuscatedExternalAccountId:'account'}});
const map=p=>google.googleEntitlementInput('owner','new',p);

test('G07 late replacement requires evidence of an effective owned item, never a pending change',()=>{
  const line={...item(),expiryTime:'2025-03-01T00:00:00Z',latestSuccessfulOrderId:'order',
    itemReplacement:{productId:'membership',basePlanId:'annual'}};
  const observed=(state,l)=>map({...purchase(state,l),startTime:'2025-02-01T00:00:00Z',linkedPurchaseToken:'previous'});
  for(const state of ['ON_HOLD','PAUSED','EXPIRED','CANCELED']){
    assert.equal(observed(state,line).googleReplacementEffective,true,state);
    for(const patch of [{itemReplacement:undefined},{latestSuccessfulOrderId:undefined},
      {itemReplacement:{productId:'unrelated'}},{expiryTime:undefined},{deferredItemReplacement:{productId:'membership'}}]){
      assert.ok(!observed(state,{...line,...patch}).googleReplacementEffective);
    }
  }
  for(const state of ['PENDING','PENDING_PURCHASE_CANCELED','UNSPECIFIED']){
    assert.ok(!observed(state,line).googleReplacementEffective);
  }
});

test('G08 cancellation during trial preserves access and emits only the cancellation transition',()=>{
  const billing=load('lib/analytics/billing',{'node:crypto':{createHash},'./contract':load('lib/analytics/contract')});
  const row=map(purchase('CANCELED',{...item(),autoRenewingPlan:{autoRenewEnabled:true}}));
  assert.equal(row.status,'trialing');assert.equal(row.trialEnd,end);assert.equal(row.autoRenews,false);
  const previous={user_id:'owner',provider:'google',environment:'production',provider_subscription_id:'new',
    status:'trialing',trial_end:end,current_period_end:end,auto_renews:true,last_verified_at:'2026-01-01T00:00:00Z'};
  assert.deepEqual(Array.from(billing.billingFacts(row,previous),f=>f.event),['trial_cancelled']);
  assert.equal(billing.billingFacts(row,{...previous,auto_renews:false}).length,0);
  assert.equal(map(purchase('CANCELED',{...item(),offerPhase:{basePrice:{}}})).status,'active');
  assert.equal(map(purchase('CANCELED',{...item(),expiryTime:'2020-01-01'})).status,'canceled');
  assert.equal(map(purchase('PENDING_PURCHASE_CANCELED')).status,'canceled');
});

test('G04 concurrent acknowledgement shares work and failure permits retry',async()=>{
  let attempts=0;
  class GoogleAuth {
    async getClient(){return {request:async()=>{if(++attempts===1)throw Error('lost');}};}
  }
  const provider=load('lib/native-subscriptions/google',{'./config':config,'../analytics/provider-evidence':{},'node:crypto':{},'google-auth-library':{GoogleAuth}});
  const ack=()=>provider.acknowledgeGooglePurchase('fixture','membership');
  const results=await Promise.allSettled([ack(),ack()]);
  assert.deepEqual(results.map(r=>r.status),['rejected','rejected']);
  assert.equal(attempts,1);
  await ack();
  assert.equal(attempts,2);
});

test('G01 current paid phase keeps verified payment and ambiguous phases create no facts',()=>{
  const verifiedPayment={verified:true,transactionId:'order',amount:699,paidAt:'2026-01-08T00:00:00Z'};
  for(const offerPhase of [{basePrice:{}},undefined,{basePrice:{},freeTrial:{}}]){
    const p=purchase('ACTIVE',{...item(),latestSuccessfulOrderId:'order',offerPhase});
    const row=map({...p,verifiedPayment});
    assert.equal(row.verifiedPayment,offerPhase?.basePrice && !offerPhase.freeTrial ? verifiedPayment : undefined);
    assert.equal(row.trialFacts,undefined);
  }
  assert.equal(map({...purchase(),linkedPurchaseToken:'old'}).trialFacts,undefined);
});

test('G01 verified current phase and matching plan determine trial and conversion',()=>{
  for(const plan of ['monthly','annual']){
    const line=item(plan);
    const trial=map(purchase('ACTIVE',line));
    assert.equal(trial.status,'trialing');assert.equal(trial.trialFacts.endsAt,end);
    for(const offerPhase of [{basePrice:{}},undefined,{freeTrial:{},basePrice:{}}]){
      const paid=map(purchase('ACTIVE',{...line,offerPhase}));
      assert.equal(paid.status,'active');assert.equal(paid.trialEnd,null);
      assert.equal(paid.trialFacts,undefined);assert.equal(paid.verifiedPayment,undefined);
    }
    line.offerDetails.offerId=plan==='monthly'?'annual-free-trial':'monthly-free-trial';
    assert.equal(map(purchase('ACTIVE',line)).status,'active');
  }
  assert.equal(map({...purchase(),testPurchase:{}}).environment,'test');
  assert.equal(map(purchase()).environment,'production');
});
test('G03 no independent access from incomplete or unknown Play states',()=>{
  for(const [state,status] of Object.entries({UNSPECIFIED:'unknown',FUTURE_STATE:'unknown',PENDING:'pending',
    PENDING_PURCHASE_CANCELED:'canceled',PAUSED:'paused',ON_HOLD:'paused',IN_GRACE_PERIOD:'grace_period',
    CANCELED:'active',EXPIRED:'expired'}))assert.equal(map(purchase(state,{...item(),offerPhase:{basePrice:{}}})).status,status,state);
  assert.equal(map(purchase('CANCELED',{...item(),expiryTime:'2020-01-01T00:00:00Z'})).status,'canceled');
});
test('G05 deferred token carries unexpired current plan regardless of order, switches at renewal',()=>{
  const current={...item(),deferredItemReplacement:{productId:'membership'},offerPhase:{basePrice:{}}};
  const future={...item('annual'),expiryTime:undefined};
  for(const lines of [[future,current],[current,future]]){
    const result=map({...purchase('ACTIVE',...lines),linkedPurchaseToken:'old'});
    assert.equal(result.plan,'monthly');assert.equal(result.currentPeriodEnd,end);
  }
  assert.equal(map({...purchase('ACTIVE',{...current,expiryTime:'2020-01-01T00:00:00Z'},item('annual')),linkedPurchaseToken:'old'}).plan,'annual');
});

test('G05 checks both privacy references and passes the link only to the entitlement snapshot',async()=>{
  const checked=[],calls=[];
  let removed=true;
  const store=load('lib/native-subscriptions/store',{
    './types':load('lib/native-subscriptions/types'),
    '@/lib/analytics/billing':{billingCollectionEnabled:()=>false},
    '@/lib/privacy/operations':{
      RemovedPrivacyOwnerError:class extends Error{},
      privacyOwnerRemoved:async(_,owner,provider,token)=>{
        checked.push([owner,provider,token]);
        return removed && token==='old';
      },
    },
  });
  const admin={rpc:async(name,body)=>{
    calls.push([name,body]);
    return {data:{id:'saved'},error:null};
  }};
  const row=map({...purchase(),linkedPurchaseToken:'old'});
  await assert.rejects(store.upsertSubscriptionEntitlement(admin,row));
  assert.deepEqual(checked,[['owner','google','new'],['owner','google','old']]);
  assert.equal(calls.length,0);
  removed=false;
  assert.equal(await store.upsertSubscriptionEntitlement(admin,row),'saved');
  assert.equal(calls.length,1);
  assert.equal(calls[0][0],'upsert_subscription_analytics_snapshot');
  assert.equal(calls[0][1].p_snapshot.p_google_linked_token,'old');
  assert.equal(calls[0][1].p_evidence,null);
});

function harness(kind) {
  const events=[];
  const h={events,p:purchase('PENDING'),fail:false};
  const route=load('app/api/native-subscriptions/'+kind+'/google/route',{
    'next/server':{NextResponse:Response},'@/lib/native-subscriptions/config':config,
    '@/lib/native-subscriptions/auth':{authenticateNativeSubscriptionRequest:async()=>({admin:{},user:{id:'owner'}})},
    '@/lib/native-subscriptions/rate-limit':{consumeSubscriptionVerificationAttempt:async()=>true},
    '@/lib/native-subscriptions/route-response':{nativeSubscriptionErrorResponse:()=>Response.json({},{status:500})},
    '@/lib/native-subscriptions/provider-events':{claimProviderEvent:async()=>'claim',completeProviderEvent:async()=>events.push('done'),failProviderEvent:async()=>events.push('failed')},
    '@/lib/privacy/operations':{privacyOwnerRemoved:async()=>false,RemovedPrivacyOwnerError:class extends Error{}},
    '@/utils/supabase/admin':{createAdminSupabaseClient:()=>({})},
    '@/lib/native-subscriptions/google':{...google,verifyGoogleRtdnIdentity:async()=>{},googleAccountReference:()=>'account',
      verifyGooglePurchase:async()=>h.p,acknowledgeGooglePurchase:async()=>{events.push('ack');if(h.fail)throw Error('lost');}},
    '@/lib/native-subscriptions/store':{findSubscriptionEntitlement:async()=>h.existing,findGoogleAccountOwner:async()=>'owner',
      getSubscriptionSummary:async()=>({}),upsertSubscriptionEntitlement:async(_,row)=>{events.push(row.status);return h.stale?null:'id';}},
  });
  const data=Buffer.from(JSON.stringify({packageName:config.DAD_HEALTH_ANDROID_PACKAGE,subscriptionNotification:{notificationType:4,purchaseToken:'new'}})).toString('base64');
  h.run=()=>route.POST({headers:new Headers(),json:async()=>({purchaseToken:'new',message:{messageId:'fixture',data}})});
  return h;
}
for(const kind of ['verify','notifications'])test('G04 '+kind+' acknowledges completed durable purchases only and retries lost acknowledgement',async()=>{
  const h=harness(kind);
  for(const state of ['PENDING','PENDING_PURCHASE_CANCELED','UNSPECIFIED','EXPIRED','ON_HOLD','PAUSED']){
    h.p=purchase(state);await h.run();assert.ok(!h.events.includes('ack'),state);
  }
  h.p=purchase();h.events.length=0;h.fail=true;
  assert.equal((await h.run()).status,500);
  assert.deepEqual(h.events.slice(0,2),['trialing','ack']);
  if(kind==='notifications')assert.equal(h.events.at(-1),'failed');
  h.fail=false;assert.equal((await h.run()).status,200);
  h.p.acknowledgementState='ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';await h.run();
  h.p=purchase();h.stale=true;await h.run();
  assert.equal(h.events.filter(x=>x==='ack').length,2);
  h.existing={user_id:'other'};h.events.length=0;
  assert.ok((await h.run()).status>=400);assert.ok(!h.events.includes('trialing'));
});
