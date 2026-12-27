import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as crypto from 'node:crypto';
import vm from 'node:vm';
import ts from 'typescript';

function load(file, dependencies = {}) {
  const exports = {};
  const js = ts.transpileModule(readFileSync('src/' + file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  vm.runInNewContext(js, { exports, URL, URLSearchParams, process:{env:{}}, require(id) {
    assert.ok(id in dependencies, id);
    return dependencies[id];
  } });
  return exports;
}
const store = load('lib/native-subscriptions/store.ts', {
  './types': load('lib/native-subscriptions/types.ts'),
  '@/lib/analytics/billing': {}, '@/lib/privacy/operations': {}, '@/utils/supabase/admin': {},
});
function fixture() {
  const h = { access:false, rows:[], manual:false, reservation:null, session:null };
  const admin = {
    rpc(name,args) {
      assert.ok(['member_feature_access','user_has_pro_access'].includes(name));
      assert.equal(args.p_user_id,'owner');
      return { data:h.access, error:h.error };
    },
    from(name) {
      return {
        select() { return this; },
        eq(column,id) {
          assert.equal(column,'user_id'); assert.equal(id,'owner');
          if (name==='subscription_entitlements') this.data=h.rows;
          return this;
        },
        order() { return this; }, limit() { return this; },
        maybeSingle() {
          if (name==='stripe_checkout_reservations') return { data:h.reservation };
          if (name==='subscription_entitlements') return { data:h.rows[0] };
          assert.equal(name,'user_profile');
          return { data:{ manual_pro_grant:h.manual, stripe_customer_id:h.customer } };
        },
      };
    },
  };
  const deps = {
    'next/server': { NextResponse: Response },
    '@/lib/native-subscriptions/auth': { authenticateNativeSubscriptionRequest:async()=>h.guest?null:{admin,user:{id:'owner'}} },
    '@/lib/native-subscriptions/store':store,
    '@/lib/native-subscriptions/config':{ requireAppleProductIds:()=>({monthly:'product'}) },
    '@/lib/native-subscriptions/google':{}, '@/lib/native-subscriptions/cancellation':{}, '@/lib/site-url':{},
    '@/lib/native-subscriptions/route-response':{nativeSubscriptionErrorResponse:()=>Response.json({}, {status:422})},
    '@/lib/stripe/checkout-reservation':load('lib/stripe/checkout-reservation.ts',{'node:crypto':crypto}),
    '@/lib/stripe/server':{getStripe:()=>({checkout:{sessions:{retrieve:async()=>{if(h.outage) throw Error('unavailable'); return h.session;}}}})},
  };
  h.webStatus=load('app/api/stripe/subscription/route.ts',{
    ...deps,'@/lib/safeError':{safeError:()=>''},
    '@/utils/supabase/server':{createServerSupabaseClient:async()=>({auth:{getUser:async()=>({data:{user:{id:'owner'}}})}})},
    '@/utils/supabase/admin':{createAdminSupabaseClient:()=>admin},
  }).GET;
  h.summary=()=>store.getSubscriptionSummary(admin,'owner');
  h.read=()=>store.canUseMemberFeatures(admin,'owner');
  for (const action of ['prepare','manage']) {
    const {POST}=load('app/api/native-subscriptions/'+action+'/route.ts',deps);
    h[action]=()=>POST({json:async()=>({provider:'apple',plan:'monthly',isPro:true,userId:'other'})});
  }
  return h;
}

test('management availability requires owned billing evidence and an actionable destination',async()=>{
  const h=fixture();
  assert.equal((await h.summary()).managementProvider,null);
  h.rows=[{provider:'stripe',status:'past_due'}];
  assert.equal((await h.summary()).canPurchase,false);
  assert.equal((await h.summary()).managementProvider,null);
  h.customer='fixture';
  assert.equal((await h.summary()).managementProvider,'stripe');
  assert.doesNotMatch(JSON.stringify(await h.summary()),/fixture/);
  for(const provider of ['apple','google']){
    h.rows=[{provider,status:'expired'}];
    assert.equal((await h.summary()).managementProvider,provider);
    assert.equal((await h.manage()).status,200);
  }
  h.rows=[];h.access=true;h.manual=true;
  assert.equal((await h.summary()).managementProvider,null);
});

test('server verification is authoritative, including manual and sponsored access',async()=>{
  const h=fixture();
  h.guest=true;
  assert.equal((await h.prepare()).status,401);
  h.guest=false;
  assert.equal((await h.prepare()).status,200);
  h.access=true;
  assert.equal((await h.summary()).primaryProvider,null);
  assert.equal((await (await h.webStatus()).json()).isSubscribed,false);
  assert.equal((await (await h.manage()).json()).code,'managed_by_dad_health');
  assert.equal((await h.prepare()).status,409);
  h.manual=true;
  assert.equal((await h.summary()).primaryProvider,'manual');
  assert.equal((await h.summary()).canPurchase,false);
  h.manual=false;
  h.rows=[{status:'expired',provider:'stripe'}, {status:'active',provider:'apple',current_period_end:'2099-01-01',auto_renews:false}];
  assert.equal((await h.summary()).primaryProvider,'apple');
  assert.equal((await (await h.webStatus()).json()).isSubscribed,true);
});

test('unknown access and failed verification never permit reads or purchases',async()=>{
  const h=fixture();
  for (const raw of [null,undefined,'true',1]) {
    h.access=raw;
    await assert.rejects(h.read());
    await assert.rejects(h.summary());
    assert.equal((await h.prepare()).status,422);
  }
  h.access=true; h.error=Error('unavailable');
  await assert.rejects(h.read());
  await assert.rejects(h.summary());
});

test('nonterminal billing blocks new purchase, expired owner can recover',async()=>{
  const h=fixture();
  for (const status of ['pending','paused','past_due','incomplete','unpaid','unknown','active']) {
    h.rows=[{provider:'apple',status}];
    const response=await h.prepare();
    assert.equal(response.status,409);
    assert.equal((await response.json()).code,'payment_pending');
    assert.equal((await h.manage()).status,200);
  }
  h.rows=[{provider:'apple',status:'active',auto_renews:true,current_period_end:'2020-01-01'}];
  assert.equal((await h.prepare()).status,409);
  h.rows=[{provider:'apple',status:'expired'}];
  assert.equal((await h.prepare()).status,200);
  assert.equal((await (await h.manage()).json()).url,'https://apps.apple.com/account/subscriptions');
});

test('Stripe reservation must be owned and resolved before native preparation',async()=>{
  const h=fixture();
  h.reservation={stripe_session_id:null,started_at:new Date().toISOString()};
  assert.equal((await h.prepare()).status,409);
  h.reservation.started_at=new Date(Date.now()-61000).toISOString();
  assert.equal((await h.prepare()).status,200);
  h.reservation.stripe_session_id='session';
  h.outage=true;
  assert.equal((await h.prepare()).status,422);
  h.outage=false;
  h.session={mode:'subscription',client_reference_id:'owner',metadata:{supabase_user_id:'owner'},status:'open'};
  assert.equal((await h.prepare()).status,409);
  h.session.status='complete';
  for(const status of ['active','past_due','incomplete','trialing']) {
    h.session.subscription={status};
    assert.equal((await h.prepare()).status,409);
  }
  h.session.subscription={status:'incomplete_expired'};
  assert.equal((await h.prepare()).status,200);
  h.session.subscription={status:'canceled'};
  assert.equal((await h.prepare()).status,200);
  h.session.status='expired';
  assert.equal((await h.prepare()).status,200);
  h.session.client_reference_id='other';
  assert.equal((await h.prepare()).status,422);
});

test('support page renders the existing crisis entry without auth or billing dependencies',()=>{
  const element=(type,props)=>({type,props});
  const deps={'react/jsx-runtime':{jsx:element,jsxs:element},'@/lib/marketingMetadata':{createMarketingMetadata:()=>({})}};
  for(const name of ['HomepageCrisis','HomepageFooter','HomepageHeader','SupportContactCards','SupportFaq','SupportHero','SupportStillStuck']) {
    deps['@/components/'+(name.startsWith('Homepage')?'homepage':'supportpage')+'/'+name]={default:name};
  }
  const page=load('app/support/page.tsx',deps).default();
  assert.ok(page.props.children.find(c=>c.type==='main').props.children.some(c=>c.type==='HomepageCrisis'));
});

test('Fitbit and Garmin reject unauthenticated, expired and unverifiable connections before OAuth', async () => {
  for (const provider of ['garmin','fitbit']) for (const step of ['connect','callback']) {
    let user=null, access=false, calls=0;
    const {GET}=load('app/api/integrations/'+provider+'/'+step+'/route.ts',{
      'next/server':{NextResponse:{redirect:url=>url.searchParams.get('error')}},
      '@/utils/supabase/admin':{}, '@/lib/wearables/tokens':{}, '@/lib/wearables/config':{},
      '@/lib/wearables/oauth-state':{verifyOAuthState:()=>({userId:'owner'})},
      '@/utils/supabase/server':{createServerSupabaseClient:async()=>({
        auth:{getUser:async()=>({data:{user}})},
        rpc:async name=>{
          assert.equal(name,'current_member_feature_access');
          calls++;
          return {data:access};
        },
      })},
    });
    const req={url:'https://fixture.invalid/',nextUrl:new URL('https://fixture.invalid/?code=fixture')};
    assert.equal(await GET(req),'auth_required');
    assert.equal(calls,0);
    user={id:'owner'};
    assert.equal(await GET(req),'membership_required');
    access=null;
    assert.equal(await GET(req),'membership_unavailable');
    assert.equal(calls,2);
  }
});

test('recovery selects unresolved billing ahead of more recently verified history',async()=>{
  const h=fixture();
  h.rows=[{provider:'google',status:'expired'},{provider:'apple',status:'past_due'}];
  assert.equal((await (await h.manage()).json()).url,'https://apps.apple.com/account/subscriptions');
  assert.equal((await h.prepare()).status,409);
  h.rows[1].status='canceled';
  assert.equal((await h.prepare()).status,200);
});

test('recovery and logout use Auth without a membership dependency',async()=>{
  const calls=[];
  const auth={
    verifyOtp:async args=>{calls.push(args.type);return {data:{user:{id:'owner'},session:{}}};},
    updateUser:async()=>{calls.push('update');return {};},
    signOut:async args=>{calls.push(args.scope);return {};},
  };
  const {POST}=load('app/api/auth/recovery/route.ts',{
    'next/server':{NextResponse:Response},'@supabase/supabase-js':{createClient:()=>({auth})},
  });
  const r=await POST(new Request('https://fixture.invalid/api/auth/recovery',{method:'POST',
    headers:{origin:'https://fixture.invalid'},body:JSON.stringify({tokenHash:'x'.repeat(32),password:'p'.repeat(20)})}));
  assert.equal(r.status,200);
  assert.deepEqual(calls,['recovery','update','global','local']);
});

test('legal pages are public and render the existing documents',()=>{
  const element=(type,props)=>({type,props});
  const deps={'react/jsx-runtime':{jsx:element,jsxs:element},'@/lib/marketingMetadata':{createMarketingMetadata:()=>({})}};
  for(const name of ['HomepageCrisis','HomepageFooter','HomepageHeader','LegalHero','LegalDocument']) {
    deps['@/components/'+(name.startsWith('Homepage')?'homepage':'legal')+'/'+name]={default:name};
  }
  for(const [page,file] of [['terms','terms.html'],['privacy','policy.html']]){
    const tree=load('app/'+page+'/page.tsx',deps).default();
    assert.equal(tree.props.children.find(c=>c.type==='main').props.children.find(c=>c.type==='LegalDocument').props.sourceFile,file);
  }
});

test('device disconnect derives owner from Auth even without membership',async()=>{
  const filters=[];
  const query={delete(){return this;},eq(key,value){filters.push([key,value]);return this;}};
  const {DELETE}=load('app/api/integrations/[provider]/route.ts',{
    'next/server':{NextResponse:Response},
    '@/utils/supabase/server':{createServerSupabaseClient:async()=>({auth:{getUser:async()=>({data:{user:{id:'owner'}}})}})},
    '@/utils/supabase/admin':{createAdminSupabaseClient:()=>({from:name=>{assert.equal(name,'user_integrations');return query;}})},
  });
  assert.equal((await DELETE(null,{params:{provider:'fitbit'}})).status,200);
  assert.deepEqual(filters,[['user_id','owner'],['provider','fitbit']]);
});

test('Google restoration re-verifies a pending purchase before refreshing access',async()=>{
  let confirmed=false, unavailable=true;
  const {POST}=load('app/api/native-subscriptions/verify/google/route.ts',{
    'next/server':{NextResponse:Response},
    '@/lib/native-subscriptions/auth':{authenticateNativeSubscriptionRequest:async()=>({admin:{},user:{id:'owner'}})},
    '@/lib/native-subscriptions/rate-limit':{consumeSubscriptionVerificationAttempt:async()=>true},
    '@/lib/native-subscriptions/google':{
      googleAccountReference:id=>id,googleEntitlementInput:()=>({status:'active'}),
      verifyGooglePurchase:async()=>{if(unavailable) throw Error('outage');return {externalAccountIdentifiers:{obfuscatedExternalAccountId:'owner'}};},
    },
    '@/lib/native-subscriptions/store':{
      findSubscriptionEntitlement:async()=>({user_id:'owner',status:'pending'}),
      upsertSubscriptionEntitlement:async(_,row)=>{confirmed=row.status==='active';},
      getSubscriptionSummary:async()=>({isPro:confirmed}),
    },
    '@/lib/native-subscriptions/route-response':{nativeSubscriptionErrorResponse:()=>Response.json({},{status:422})},
  });
  const verify=()=>POST({json:async()=>({purchaseToken:'fixture'})});
  assert.equal((await verify()).status,422);
  assert.equal(confirmed,false);
  unavailable=false;
  assert.equal((await (await verify()).json()).summary.isPro,true);
});
