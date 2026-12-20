import test from 'node:test'; import assert from 'node:assert/strict';
import { Transform, PassThrough } from 'node:stream';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const src=pathToFileURL(resolve('src')+'/').href;
const C={pages:[],reads:0,auth:true,allowed:true};
globalThis.__layout=C;
class MockPDF extends PassThrough {
 constructor(){super();this.page={height:841.89,width:595.28};this._font={font:{hasGlyphForCodePoint:()=>true}};this.pages=[[]];C.pages.push(this.pages);}
 registerFont(){return this;} font(){return this;} fontSize(s){this.size=s;return this;} fillColor(){return this;} strokeColor(){return this;} rect(){return this;} roundedRect(){return this;} fill(){return this;} stroke(){return this;} moveTo(){return this;} lineTo(){return this;} moveDown(){return this;}
 widthOfString(s){return [...s].length*(this.size??11)*.52;}
 text(s,x,y){assert.ok(x+this.widthOfString(s)<=this.page.width+1,'horizontal overflow: '+s);assert.ok(y>=0 && y<=this.page.height,'vertical overflow');this.pages.at(-1).push(s);return this;}
 addPage(){this.pages.push([]);this.emit('pageAdded');return this;}
 end(){return super.end(Buffer.from('%PDF-fixture'));}
}
function* tokens(value){
 if(Array.isArray(value)){yield {name:'startArray'};for(const v of value)yield* tokens(v);yield {name:'endArray'};}
 else if(value!==null && typeof value==='object'){yield {name:'startObject'};for(const [key,v] of Object.entries(value)){yield {name:'keyValue',value:key};yield* tokens(v);}yield {name:'endObject'};}
 else if(typeof value==='string'||typeof value==='number'){const type=typeof value==='string'?'String':'Number';yield {name:'start'+type};const s=String(value);for(let i=0;i<s.length;i+=100)yield {name:type.toLowerCase()+'Chunk',value:s.slice(i,i+100)};yield {name:'end'+type};}
 else yield {name:value===null?'nullValue':value?'trueValue':'falseValue'};
}
globalThis.__MockPDF=MockPDF;
globalThis.__parser=()=>{let s='';return new Transform({readableObjectMode:true,transform(chunk,_enc,cb){s+=chunk;cb();},flush(cb){try{for(const token of tokens(JSON.parse(s)))this.push(token);cb();}catch(e){cb(e);}}});};
const mock=code=>'data:text/javascript,'+encodeURIComponent(code);
const auth=mock(`
const h=globalThis.__layout;export class PrivacyError extends Error {constructor(code,status=503){super(code);this.status=status;}}
export const isId=i=>/^[0-9a-f-]{36}$/.test(i);
export const privacyStage=()=>{},tracePrivacy=(_r,f)=>f(),privacyRpcFailure=()=>new PrivacyError('unavailable'),privacyFailure=e=>new Response(null,{status:e.status??503});
export async function authenticatePrivacy(){if(!h.auth)throw new PrivacyError('unauthorized',401);return {user:{id:'fixture-owner'},admin:{rpc:async(_name,args)=>{h.reads++;if(!h.allowed)return {data:null};if(args.p_user_id!=='fixture-owner')throw Error('owner');return {data:{text:'{}',length:2}}},from:()=>({select:()=>({eq:()=>({single:async()=>({data:{generatedAt:'2026-11-18T10:00:00Z'}})})})})}};}
`);
const hooks=registerHooks({resolve(specifier,ctx,next){
 if(ctx.parentURL?.startsWith(src)){
  if(specifier==='pdfkit')return {url:mock('export default globalThis.__MockPDF'),shortCircuit:true};
  if(specifier==='stream-json')return {url:mock('export default {parser:globalThis.__parser}'),shortCircuit:true};
  if(specifier==='@/lib/privacy/auth')return {url:auth,shortCircuit:true};
  if(specifier==='@/lib/privacy/export-pdf')return {url:new URL('lib/privacy/export-pdf.ts',src).href,shortCircuit:true};
 }
 return next(specifier,ctx);
}});
const {renderExportPdf}=await import(new URL('lib/privacy/export-pdf.ts',src));
const {GET}=await import(new URL('app/api/account/exports/[id]/download/route.ts',src));
hooks.deregister();
const value={generatedAt:'2026-11-18T10:00:00Z',formatVersion:1,fieldExplanations:{null:'No value'},sections:{
 journal_entries:[{content:'SAVED_JOURNAL',details:{optionalAnalytics:'SAVED_NESTED_VALUE'}}],
 optionalAnalytics:Array.from({length:4000},(_,i)=>({id:'RAW_EVENT_'+i,event:'RAW_TELEMETRY',properties:{text:'RAW_PROPERTY',nullable:null,embedded:[{},[],false,99,'RAW_TEXT']}})),
 posthogProfiles:{'145008':[{id:'RAW_PROFILE'}],'162656':[{properties:{x:'RAW_LEGACY'}}]},
 analyticsExportCoverage:{data:'RAW_COVERAGE'},analyticsRecovery:'RAW_STRING',analyticsExposure:null,
 analyticsReturnCohort:27,analyticsSuppressionKeys:[],
 optionalAnalyticsConsent:[{granted:true}],billingAnalyticsChoice:{enabled:false},
 imported_workouts:[{activity_name:'Walking',duration_minutes:30}],weight_logs:[{weight_kg:72.5}],sleep_logs:[{hours:7.5,quality:null}]
}};
test('actual PDF presentation logic excludes only raw top-level analytics while retaining saved data',async()=>{
 const input=()=> (async function*(){yield JSON.stringify(value);})();
 const current=await renderExportPdf(input(),value.generatedAt,undefined,undefined,3);
 try{console.log({syntheticFontLayoutPages:current.pages,analyticsRecords:4000});
 assert.ok(current.pages<=4);
 const text=C.pages.at(-1).flat().join(' ');assert.doesNotMatch(text,/RAW_/);
 for(const expected of ['SAVED_JOURNAL','SAVED_NESTED_VALUE','4,000 saved analytics event records','Analytics consent','Billing analytics preference','Walking','72.5','7.5','No saved value (null)'])assert.ok(text.includes(expected),expected);
 }finally{await current.dispose();}
});
test('v2 pinned layout retains prior analytics representation for uncertain retry',async()=>{
 const compact={...value,sections:{optionalAnalytics:[{id:'RAW_EVENT_V2'}]}};
 const prior=await renderExportPdf((async function*(){yield JSON.stringify(compact);})(),value.generatedAt,undefined,undefined,2);
 try{assert.ok(C.pages.at(-1).flat().join(' ').includes('RAW_EVENT_V2'));}finally{await prior.dispose();}
});
test('browser authorization redirects only before delivering anything, API stays 401/404, valid JSON downloads',async()=>{
 const id='11111111-1111-4111-8111-111111111111';
 const get=(format,headers={})=>GET(new Request('https://fixture.invalid/api/account/exports/'+id+'/download?format='+format,{headers}),{params:Promise.resolve({id})});
 const browser={Accept:'text/html,application/xhtml+xml','Sec-Fetch-Mode':'navigate'};
 C.auth=false;
 for(const format of ['pdf','json']){
 const res=await get(format,browser);assert.equal(res.status,303);assert.equal(res.headers.get('location'),'/privacy-request/confirm?download='+id+'&format='+format+'&signin=1');assert.equal(await res.text(),'');assert.equal((await get(format,{...browser,Authorization:'Bearer x'})).status,401);assert.equal((await get(format)).status,401);assert.equal(C.reads,0);}
 C.auth=true;C.allowed=false;const bad=await get('pdf',browser);assert.equal(bad.status,303);assert.match(bad.headers.get('location'),/unavailable=1$/);assert.equal((await get('pdf')).status,404);
 C.allowed=true;const good=await get('json',browser);assert.equal(good.status,200);assert.match(good.headers.get('content-disposition'),/^attachment/);assert.deepEqual(await good.json(),{});
 const pdf=await get('pdf',browser);assert.equal(pdf.status,200);
 assert.equal(pdf.headers.get('content-disposition'),'attachment; filename="dad-health-my-data.pdf"');
 assert.equal(await pdf.text(),'%PDF-fixture');
});

function tsx(path,deps,extras={}){
 const exports={};
 const react={jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props}),Fragment:'Fragment'};
 vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../'+path,import.meta.url),'utf8'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{
  exports,require:id=>id==='react/jsx-runtime'?react:deps[id],...extras
 });return exports.default;
}
const id='11111111-1111-4111-8111-111111111111';
test('legacy link routes exclusively to download UI; account-management page remains separate',async()=>{
 const page=tsx('src/app/privacy-request/confirm/page.tsx',{
  '@/components/privacyrequest/PrivacyRequestConfirmation':{__esModule:true,default:'AccountManagement'},
  '@/components/privacyrequest/PrivacyExportDownload':{__esModule:true,default:'DownloadOnly'},
  '@/lib/privacy/auth':{isId:value=>value===id}
 });
 for(const params of [{download:id},{download:id,format:'json'},{download:id,format:'pdf',signin:'1'},{download:id,unavailable:'1'}]){
  const result=await page({searchParams:Promise.resolve(params)});
  assert.equal(result.type,'DownloadOnly');assert.equal(result.props.id,id);
  assert.equal(result.props.format,params.format??'pdf');
  assert.equal(result.props.autoStart,!params.signin&&!params.unavailable);
 }
 assert.equal((await page({searchParams:Promise.resolve({})})).type,'AccountManagement');
 assert.equal((await page({searchParams:Promise.resolve({download:'invalid'})})).type,'main');
 for(const format of ['zip', '', ['pdf', 'json']]){
  assert.equal((await page({searchParams:Promise.resolve({download:id,format})})).type,'main');
 }
});
test('download-only page starts signed-in legacy link once and retains format through sign-in',()=>{
 const applied=[];let session={user:null,loading:false},started={current:false};
 const component=tsx('src/components/privacyrequest/PrivacyExportDownload.tsx',{
  react:{useEffect:fn=>fn(),useRef:()=>started,useState:()=>[false,()=>{}]},
  '@/contexts/AuthContext':{useAuth:()=>session},
  '@/components/AuthModal':{__esModule:true,default:'AuthModal'}
 },{window:{location:{assign:href=>applied.push(href)}}});
 const props={id,format:'json',autoStart:true,unavailable:false};
 function walk(n){return !n?[]:Array.isArray(n)?n.flatMap(walk):typeof n==='object'?[n,...walk(n.props?.children)]:[];}
 const signedOut=component(props),auth=walk(signedOut).find(n=>n.type==='AuthModal');
 const href='/api/account/exports/'+id+'/download?format=json';
 assert.equal(auth.props.returnTo,href);assert.equal(auth.props.existingAccountOnly,true);assert.deepEqual(applied,[]);
 session={user:{id:'owner'},loading:false};
 component(props);component(props);assert.deepEqual(applied,[href]);
 started.current=false;applied.length=0;
 component({...props,autoStart:false,unavailable:true});assert.deepEqual(applied,[]);
 auth.props.onSuccess();assert.deepEqual(applied,[href]);
});
