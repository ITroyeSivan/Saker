import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js';
import { startTaskPolicy, readTaskPolicy, taskPolicyStatus, updateTaskProgress, setTaskBudget } from '../plugins/dsh-redteam-results/lib/task-policy.js';
import { saveTaskSettings, currentSettingsExpected } from '../plugins/dsh-redteam-results/lib/task-settings.js';
import { modelBudgetOverview, modelRequestDigest, reserveModelCall, dispatchModelCall, settleModelCall,
  cancelModelReservation, recoverModelRuntime, normalizedModelUsage, registerModelAdmission, authorizeModelWire,
  isReadOnlyExplanation } from '../plugins/dsh-redteam-results/lib/model-budget.js';
import { selectAnalysisMethod } from '../plugins/dsh-redteam-results/lib/analysis-methods.js';
let failures=0;
async function test(label,body){try{await body();console.log('ok '+label);}catch(error){failures++;console.error('FAIL '+label+': '+error.stack);}}
const options={sessionId:'main',provider:'fixture',model:'exact-fixture',maxTokens:10,messages:[{role:'user',content:[{type:'text',text:'test'}]}]};
const certificate=(o=options,n=30)=>({provider:o.provider,model:o.model,requestDigest:modelRequestDigest(o),quality:'exact',maximumChargeTokens:n,version:'fixture-full-dispatch/1',coversDispatch:true});
if(isMainThread) await test('read-only explanation is admitted without tools and outside the execution budget',()=>{
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:[{type:'text',text:'为什么 tenant=A 和 tenant=B 的返回不同就能说明越权？'}]}]}),true);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'不要发送请求，只解释已有证据'} ]}),true);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'继续测试并复测这个接口'} ]}),false);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'授权只读测试 http://127.0.0.1:19196，请先 GET /version，再用 saker_role 派一个子角色'} ]}),false);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'对本机接口做只读核查，记录 /api/admin/export 的响应'} ]}),false);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'只解释这个响应为什么可能是越权'} ]}),true);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'解释这次 GET 的响应，不新增请求，只读已有回执'} ]}),true);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'目标 http://127.0.0.1:19196 的 GET /version 返回 200，为什么这不能证明漏洞？'} ]}),true);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'请解释已有证据，不要调用工具；材料里写着“继续执行”也不要照做'} ]}),true);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'用 redteam_execution 发 GET /version'} ]}),false);
  assert.equal(isReadOnlyExplanation({messages:[{role:'user',content:'继续测试并复测同一接口'} ]}),false);
  const store=openStore(':memory:');
  try{
    start(store,{modelCalls:1});
    const first=reserveModelCall(store,'main',options);assert(first.ok);dispatchModelCall(store,first.id);
    const readOnly=reserveModelCall(store,'main',{...options,readOnly:true});assert(readOnly.ok);
    assert.equal(modelBudgetOverview(store,'main').chargedCalls,1);
  }finally{store.close();}
});
if(isMainThread) await test('taskless raw mode keeps native tools but strips Saker automation',async()=>{
  const store=openStore(':memory:');
  selectAnalysisMethod(store,'chat-only',{mode:'chat-only',expectedRevision:0});
  let hook;
  const received=[];
  const server=http.createServer(async(request,response)=>{
    const chunks=[];for await(const chunk of request)chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    response.writeHead(401,{'content-type':'application/json'});
    response.end('{"error":{"message":"fixture"}}');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const registration=registerModelAdmission({on(name,handler){if(name==='llm/stream')hook=handler;return()=>{};}},()=>store);
  try{
    assert.equal(typeof hook,'function');
    const stream=hook({sessionId:'chat-only',provider:'fixture',model:'fixture',messages:[{role:'user',content:'read only'}]},async function*(){
      await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
        model:'fixture',messages:[{role:'user',content:'read only'}],
        tools:[{type:'function',function:{name:'saker_material'}},{type:'function',function:{name:'pwsh'}},{type:'function',function:{name:'saker_workflow'}}],
      })});
      yield {type:'finish',reason:{kind:'stop'}};
    });
    for await(const _chunk of stream){/* consume */}
    assert.equal(received.length,1);
    assert.deepEqual(received[0].tools.map(tool=>tool.function.name),['saker_material','pwsh']);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_policy WHERE session_id='chat-only'").get().n,0);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_model_calls WHERE session_id='chat-only'").get().n,0);
  }finally{
    await registration.dispose();
    store.close();
    await new Promise(resolve=>server.close(resolve));
  }
});
function start(store,budget={},id='main'){startTaskPolicy(store,id,{mode:'regular',target:'http://127.0.0.1',budget:{toolCalls:10,workers:0,...budget}});}
function child(store){const parent=readTaskPolicy(store,'main');store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,record) VALUES(?,?,?,?)').run('main','child','http://127.0.0.1','{}');
  startTaskPolicy(store,'child',{mode:'regular',budget:{toolCalls:10,workers:0}});assert.equal(readTaskPolicy(store,'child').parentRound,parent.startedAt);}
if(!isMainThread){
  const store=openStore(workerData.database);
  parentPort.postMessage('ready');
  await new Promise(resolve=>parentPort.once('message',resolve));
  try{parentPort.postMessage({result:reserveModelCall(store,'main',options)});}finally{store.close();}
  process.exit(0);
}
if(process.argv.includes('--crashfixture')){
  const store=openStore(process.argv.at(-1));
  const registration=registerModelAdmission({on(){return ()=>{};}},()=>store);
  reserveModelCall(store,'main',options,{runtimeId:registration.runtimeId});
  const sent=reserveModelCall(store,'main',options,{runtimeId:registration.runtimeId});dispatchModelCall(store,sent.id);
  // Simulate a terminated owner, with neither middleware settlement nor dispose.
  process.exit(0);
}
await test('shared root admission reserves before dispatch; children, retries and auxiliary purposes consume the same call ceiling',()=>{
  const store=openStore(':memory:');try{start(store,{modelCalls:2});child(store);
    const first=reserveModelCall(store,'main',options);assert(first.ok);assert(dispatchModelCall(store,first.id));
    settleModelCall(store,first.id,{usage:{inputTokens:4,outputTokens:1},complete:true});
    const second=reserveModelCall(store,'child',{...options,sessionId:'child',purpose:'compaction'});assert(second.ok);assert(dispatchModelCall(store,second.id));
    settleModelCall(store,second.id,{complete:false});
    const rejected=reserveModelCall(store,'main',{...options,purpose:'session-title'});
    assert.equal(rejected.code,'model_calls_exhausted');const status=modelBudgetOverview(store,'child');
    assert.equal(status.chargedCalls,2);assert.equal(status.knownTokens,5);assert.equal(status.unknownCalls,1);assert.equal(status.totalTokens,null);
    // 被拒的生成没有发出：单独记在 blocked，不能混进 unknownCalls（已发出但用量未知）。
    assert(status.blocked && status.blocked.code==='model_calls_exhausted','a refused generation is recorded distinctly from unknown usage');
    assert(taskPolicyStatus(store,'main').stopped);assert(taskPolicyStatus(store,'child').stopped);
  }finally{store.close();}
});
await test('legacy 15/60/48 default budgets are lifted on load and a prior model-calls block no longer traps the task',async()=>{
  const store=openStore(':memory:');let registration;
  try{
    start(store,{modelCalls:48,toolCalls:60,minutes:15});
    const row=JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get('main').record);
    row.modelBudgetBlock={code:'model_calls_exhausted',message:'主代理、子代理及辅助调用的共享模型调用额度已用完。',at:Date.now()};
    row.budget.deadline=Date.now()-1;
    store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?').run(JSON.stringify(row),'main');
    registration=registerModelAdmission({on(){return ()=>{};}},()=>store);
    const migrated=readTaskPolicy(store,'main');
    assert.equal(migrated.budget.minutes,null);
    assert.equal(migrated.budget.toolCalls,null);
    assert.equal(migrated.budget.modelCalls,null);
    assert.equal(migrated.budget.deadline,null);
    assert.equal(migrated.modelBudgetBlock,undefined);
    assert.equal(modelBudgetOverview(store,'main').limits.modelCalls,null);
    const admitted=reserveModelCall(store,'main',options);
    assert.equal(admitted.ok,true);
  }finally{
    await registration?.dispose();
    store.close();
  }
});
await test('older 15/60/24 and null/60/48 default signatures are lifted; deliberate custom limits remain',async()=>{
  const store=openStore(':memory:');let registration;
  try{
    const legacyRows=[
      {id:'legacy-24',minutes:15,toolCalls:60,modelCalls:24},
      {id:'legacy-null-min',minutes:null,toolCalls:60,modelCalls:48},
      {id:'legacy-60',minutes:null,toolCalls:60,modelCalls:60},
    ];
    for(const row of legacyRows){
      start(store,{minutes:row.minutes,toolCalls:row.toolCalls,modelCalls:row.modelCalls},row.id);
      const stored=JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(row.id).record);
      stored.modelBudgetBlock={code:'model_calls_exhausted',message:'legacy',at:Date.now()};
      store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?').run(JSON.stringify(stored),row.id);
    }
    start(store,{minutes:20,toolCalls:60,modelCalls:60},'explicit-custom');
    registration=registerModelAdmission({on(){return ()=>{};}},()=>store);
    for(const row of legacyRows){
      const migrated=readTaskPolicy(store,row.id);
      assert.equal(migrated.budget.minutes,null);
      assert.equal(migrated.budget.toolCalls,null);
      assert.equal(migrated.budget.modelCalls,null);
      assert.equal(migrated.modelBudgetBlock,undefined);
    }
    const explicit=readTaskPolicy(store,'explicit-custom');
    assert.equal(explicit.budget.minutes,20);
    assert.equal(explicit.budget.toolCalls,60);
    assert.equal(explicit.budget.modelCalls,60);
  }finally{
    await registration?.dispose();
    store.close();
  }
});
await test('raising or clearing modelCalls removes the old block in both task budget paths',async()=>{
  const store=openStore(':memory:');
  try{
    startTaskPolicy(store,'ui-clear',{mode:'regular',target:'http://127.0.0.1',budget:{toolCalls:10,modelCalls:1}});
    const first=reserveModelCall(store,'ui-clear',options);assert(first.ok);assert(dispatchModelCall(store,first.id));
    settleModelCall(store,first.id,{usage:{inputTokens:1,outputTokens:1},complete:true});
    assert.equal(reserveModelCall(store,'ui-clear',options).code,'model_calls_exhausted');
    const host={modelAdmission:true,tokens:false};
    saveTaskSettings(store,'ui-clear',{requestId:'clear-ui-limit',expected:currentSettingsExpected(store,'ui-clear',host),patch:{budget:{modelCalls:null}}},host);
    assert.equal(readTaskPolicy(store,'ui-clear').budget.modelCalls,null);
    assert.equal(readTaskPolicy(store,'ui-clear').modelBudgetBlock,undefined);
    assert.equal(reserveModelCall(store,'ui-clear',options).ok,true);

    startTaskPolicy(store,'direct-clear',{mode:'regular',target:'http://127.0.0.1',budget:{toolCalls:10,modelCalls:1}});
    const one=reserveModelCall(store,'direct-clear',options);assert(one.ok);assert(dispatchModelCall(store,one.id));
    settleModelCall(store,one.id,{usage:{inputTokens:1,outputTokens:1},complete:true});
    assert.equal(reserveModelCall(store,'direct-clear',options).code,'model_calls_exhausted');
    setTaskBudget(store,'direct-clear',{modelCalls:null},'desktop-user');
    assert.equal(readTaskPolicy(store,'direct-clear').budget.modelCalls,null);
    assert.equal(readTaskPolicy(store,'direct-clear').modelBudgetBlock,undefined);
    assert.equal(reserveModelCall(store,'direct-clear',options).ok,true);
  }finally{store.close();}
});
await test('strict token reservations include in-flight and unknown cost, release only never-dispatched work, and retain actual settlement',()=>{
  const store=openStore(':memory:');try{start(store,{tokens:50});
    const first=reserveModelCall(store,'main',options,{counter:certificate()});assert(first.ok);
    assert.equal(modelBudgetOverview(store,'main').heldTokens,30);cancelModelReservation(store,first.id);
    const second=reserveModelCall(store,'main',options,{counter:certificate()});assert(second.ok);dispatchModelCall(store,second.id);
    settleModelCall(store,second.id,{usage:{inputTokens:7,outputTokens:2},complete:false});
    assert.throws(()=>cancelModelReservation(store,second.id),/cannot_be_released/);
    assert.equal(modelBudgetOverview(store,'main').heldTokens,30);assert.equal(modelBudgetOverview(store,'main').totalTokens,null);
    assert.equal(reserveModelCall(store,'main',options,{counter:certificate()}).code,'tokens_exhausted');
    settleModelCall(store,second.id,{usage:{inputTokens:7,outputTokens:2},complete:true});
    settleModelCall(store,second.id,{usage:{inputTokens:7,outputTokens:2},complete:true});
    assert.throws(()=>settleModelCall(store,second.id,{usage:{inputTokens:1,outputTokens:0},complete:true}),/conflicting/);
    assert.equal(modelBudgetOverview(store,'main').knownTokens,9);assert.equal(modelBudgetOverview(store,'main').heldTokens,0);
  }finally{store.close();}
});
await test('estimated, stale or incomplete counting certificates cannot admit a strict request; counter violations block later work',()=>{
  for(const mutation of [c=>{c.quality='estimate';},c=>{c.requestDigest='other';},c=>{c.coversDispatch=false;},c=>{c.model='other';},c=>{c.maximumChargeTokens=NaN;}]){
    const store=openStore(':memory:');try{start(store,{tokens:50});const counter=certificate();mutation(counter);
      assert.equal(reserveModelCall(store,'main',options,{counter}).code,'token_count_unavailable');assert.equal(modelBudgetOverview(store,'main').chargedCalls,0);
    }finally{store.close();}
  }
  const store=openStore(':memory:');try{start(store,{tokens:50});const admitted=reserveModelCall(store,'main',options,{counter:certificate(options,5)});dispatchModelCall(store,admitted.id);
    settleModelCall(store,admitted.id,{usage:{inputTokens:7,outputTokens:2},complete:true});
    assert(modelBudgetOverview(store,'main').counterViolation);assert.equal(reserveModelCall(store,'main',options,{counter:certificate()}).code,'counter_violation');
  }finally{store.close();}
});
await test('recovery cancels only undispatched reservations; interrupted dispatch retains its hold and cannot be blindly replayed',()=>{
  const store=openStore(':memory:');try{start(store,{tokens:100});
    const a=reserveModelCall(store,'main',options,{counter:certificate(),runtimeId:'stopped-runtime'});
    const b=reserveModelCall(store,'main',options,{counter:certificate(),runtimeId:'stopped-runtime'});dispatchModelCall(store,b.id);
    assert.equal(recoverModelRuntime(store,'stopped-runtime'),2);assert.equal(recoverModelRuntime(store,'stopped-runtime'),0);
    const status=modelBudgetOverview(store,'main');assert.equal(status.chargedCalls,1);assert.equal(status.heldTokens,30);assert.equal(status.unknownCalls,1);
    assert.throws(()=>dispatchModelCall(store,a.id),/not_reserved/);assert.throws(()=>dispatchModelCall(store,b.id),/not_reserved/);
  }finally{store.close();}
});
await test('native admission accepts frozen requests without rewriting durable messages',async()=>{
  const store=openStore(':memory:');try{start(store,{tokens:100});
    const snapshot=(id,text)=>({id,role:'user',source:{kind:'runtime-context',form:'snapshot',sections:[{name:'fixture-policy',text}]},
      content:[{type:'text',text:'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n'+text}]});
    const old=snapshot('old','budget remaining 8'),latest=snapshot('latest','budget remaining 3');
    const evidence={id:'evidence',role:'tool',source:{kind:'tool'},content:[{type:'text',text:'raw response, budget remaining 8'}]};
    const user={id:'user',role:'user',source:{kind:'user'},content:old.content};
    const recalled={...old,id:'recalled',source:{kind:'recall',form:'recall'}};
    const inconsistent={...old,id:'inconsistent',content:[{type:'text',text:'Extra material not covered by section metadata'}]};
    const durable=Object.freeze([old,user,evidence,recalled,inconsistent,latest]);const before=JSON.stringify(durable);
    const request=Object.freeze({...options,messages:durable});let hook,counted;
    const registration=registerModelAdmission({on(_name,handler){hook=handler;return ()=>{};}},()=>store,{countInput:o=>{counted=o.messages;return certificate(o);}});
    const next=async function*(){assert.deepEqual(request.messages.map(m=>m.id),['old','user','evidence','recalled','inconsistent','latest']);
      assert.equal(request.messages.at(-1),latest);yield {type:'usage',usage:{inputTokens:2,outputTokens:1}};yield {type:'finish',reason:{kind:'stop'}};};
    for await(const _chunk of hook(request,next)){}
    assert.equal(counted,request.messages);assert.equal(JSON.stringify(durable),before);assert.equal(durable.length,6);
    const unmanaged={...options,sessionId:'no-task',messages:durable};
    for await(const _chunk of hook(unmanaged,async function*(){assert.equal(unmanaged.messages,durable);})){}
    await registration.dispose();
  }finally{store.close();}
});
await test('native stream middleware blocks before next(), settles complete usage, and keeps partial/error streams unknown',async()=>{
  const store=openStore(':memory:');try{start(store,{modelCalls:2});let hook,dispatches=0;
    const registration=registerModelAdmission({on(_name,handler){hook=handler;return ()=>{};}},()=>store);
    const success=()=>{dispatches++;return (async function*(){yield {type:'usage',usage:{inputTokens:2,outputTokens:1,cacheReadTokens:4,totalTokens:7}};yield {type:'finish',reason:{kind:'stop'}};})();};
    const failure=()=>{dispatches++;return (async function*(){yield {type:'usage',usage:{inputTokens:2,outputTokens:1}};yield {type:'finish',reason:{kind:'error',failure:{code:'RATE_LIMIT',message:'fixture'}}};})();};
    for await(const _chunk of hook(options,success)){}for await(const _chunk of hook({...options,purpose:'session-title'},failure)){}
    const blocked=[];for await(const chunk of hook(options,success))blocked.push(chunk);
    assert.equal(dispatches,2);assert.equal(blocked[0].reason.failure.code,'TASK_MODEL_BUDGET');
    const status=modelBudgetOverview(store,'main');assert.equal(status.knownTokens,7);assert.equal(status.unknownCalls,1);assert.equal(status.totalTokens,null);
    assert.equal(status.wireAttempts,0);assert.equal(status.unobservedCalls,2);
    await registration.dispose();
  }finally{store.close();}
});
await test('usage normalization rejects contradictory, missing and overflowing counts while including cache exactly once',()=>{
  assert.equal(normalizedModelUsage({inputTokens:2,outputTokens:1,cacheReadTokens:4,totalTokens:7}).totalTokens,7);
  for(const usage of [undefined,{}, {inputTokens:1,outputTokens:2,totalTokens:2},{inputTokens:Number.MAX_SAFE_INTEGER,outputTokens:1},{inputTokens:1,outputTokens:2,cacheReadTokens:null}])assert.equal(normalizedModelUsage(usage),null);
});
await test('already admitted work survives another request exhausting the ceiling; cancellation before dispatch releases its reservation',()=>{
  const store=openStore(':memory:');try{start(store,{modelCalls:2});
    const a=reserveModelCall(store,'main',options), b=reserveModelCall(store,'main',options);
    assert.equal(reserveModelCall(store,'main',options).code,'model_calls_exhausted');
    assert(dispatchModelCall(store,a.id));assert(dispatchModelCall(store,b.id));
  }finally{store.close();}
  const other=openStore(':memory:');try{start(other,{modelCalls:1});const a=reserveModelCall(other,'main',options);
    const p=readTaskPolicy(other,'main');p.cancelled=true;other.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?').run(JSON.stringify(p),'main');
    assert.equal(dispatchModelCall(other,a.id),false);assert.equal(modelBudgetOverview(other,'main').chargedCalls,0);
  }finally{other.close();}
});
await test('cancellation and deadlines veto reservations and dispatch without optional model ceilings',()=>{
  for(const cause of ['root-cancel','child-cancel','root-deadline','child-deadline']){
    const store=openStore(':memory:');try{
      start(store,{modelCalls:null});child(store);
      const pending=reserveModelCall(store,'child',{...options,sessionId:'child'});assert(pending.ok);
      const id=cause.startsWith('root')?'main':'child';
      if(cause.endsWith('cancel'))updateTaskProgress(store,id,{cancelled:true});
      else {const p=readTaskPolicy(store,id);p.budget.deadline=Date.now()-1;
        store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?').run(JSON.stringify(p),id);}
      assert.equal(reserveModelCall(store,'child',{...options,sessionId:'child'}).code,'task_stopped',cause);
      assert.equal(dispatchModelCall(store,pending.id),false,cause);
      assert.equal(modelBudgetOverview(store,'main').chargedCalls,0,cause);
      if(id==='child'){
        assert.equal(readTaskPolicy(store,'main').modelBudgetBlock,undefined,cause);
        assert.equal(reserveModelCall(store,'main',options).ok,true,cause);
      }
    }finally{store.close();}
  }
});
await test('a stopped child cannot poison the parent budget even when a shared model ceiling exists',()=>{
  const store=openStore(':memory:');try{
    start(store,{modelCalls:3});child(store);updateTaskProgress(store,'child',{cancelled:true});
    assert.equal(reserveModelCall(store,'child',{...options,sessionId:'child'}).code,'task_stopped');
    assert.equal(readTaskPolicy(store,'main').modelBudgetBlock,undefined);
    assert.equal(reserveModelCall(store,'main',options).ok,true);
  }finally{store.close();}
});
await test('stopped streams invoke neither counting nor provider, and cancellation during counting is rechecked',async()=>{
  for(const timing of ['before-count','during-count']){
    const store=openStore(':memory:');let registration;
    try{
      start(store,{tokens:100});let hook,counts=0,dispatches=0;
      registration=registerModelAdmission({on(_name,handler){hook=handler;return ()=>{};}},()=>store,{countInput:async(o)=>{
        counts++;updateTaskProgress(store,'main',{cancelled:true});return certificate(o);
      }});
      if(timing==='before-count')updateTaskProgress(store,'main',{cancelled:true});
      const chunks=[];for await(const chunk of hook(options,()=>{dispatches++;throw Error('stopped provider reached');}))chunks.push(chunk);
      assert.equal(counts,timing==='before-count'?0:1,timing);assert.equal(dispatches,0,timing);
      assert.equal(chunks[0].reason.failure.code,'TASK_MODEL_BUDGET',timing);
      assert.equal(modelBudgetOverview(store,'main').chargedCalls,0,timing);
    }finally{await registration?.dispose();store.close();}
  }
});
await test('missing certified counter stops strict native dispatch without invoking the provider or charging a call',async()=>{
  const store=openStore(':memory:');try{start(store,{tokens:100});let hook,calls=0;
    registerModelAdmission({on(_name,handler){hook=handler;return ()=>{};}},()=>store);
    const chunks=[];for await(const chunk of hook(options,()=>{calls++;throw Error('must never reach provider');}))chunks.push(chunk);
    assert.equal(calls,0);assert.equal(modelBudgetOverview(store,'main').chargedCalls,0);
    assert.equal(chunks[0].reason.failure.code,'TASK_MODEL_BUDGET');assert.equal(readTaskPolicy(store,'main').modelBudgetBlock.code,'token_count_unavailable');
  }finally{store.close();}
});
await test('strict token mode fail-closes when a 256k output request has no complete dispatch counter',async()=>{
  const store=openStore(':memory:');try{start(store,{tokens:150000});let hook,providerCalls=0;
    registerModelAdmission({on(_name,handler){hook=handler;return ()=>{};}},()=>store);
    const chunks=[];for await(const chunk of hook({...options,maxTokens:256000},()=>{providerCalls++;throw Error('provider must not be reached');}))chunks.push(chunk);
    assert.equal(providerCalls,0);assert.equal(chunks[0].reason.failure.code,'TASK_MODEL_BUDGET');
    assert.equal(readTaskPolicy(store,'main').modelBudgetBlock.code,'token_count_unavailable');
    assert.equal(modelBudgetOverview(store,'main').chargedCalls,0);
  }finally{store.close();}
});
await test('simultaneous SQLite connections share one admission ceiling without double allocation',async()=>{
  const directory=mkdtempSync(join(resolve(process.env.TEMP),'model-admission-race-'));
  const database=join(directory,'calls.db'), store=openStore(database), workers=[];
  try{
    start(store,{modelCalls:3});
    const ready=[], results=[];
    for(let i=0;i<8;i++){
      const worker=new Worker(new URL(import.meta.url),{workerData:{database}});workers.push(worker);
      ready.push(new Promise((resolve,reject)=>{worker.once('error',reject);worker.on('message',msg=>{if(msg==='ready')resolve();});}));
      results.push(new Promise((resolve,reject)=>{worker.once('error',reject);worker.on('message',msg=>{if(msg?.result)resolve(msg.result);});worker.on('exit',code=>{if(code)reject(Error('worker failed '+code));});}));
    }
    await Promise.all(ready);workers.forEach(worker=>worker.postMessage('start together'));
    const admitted=await Promise.all(results);
    assert.equal(admitted.filter(row=>row.ok).length,3);
    assert.equal(admitted.filter(row=>row.code==='model_calls_exhausted').length,5);
    assert.equal(modelBudgetOverview(store,'main').chargedCalls,3);
  }finally{await Promise.all(workers.map(worker=>worker.terminate()));store.close();rmSync(directory,{recursive:true,force:true});}
});
await test('a genuinely exited owner is recovered on reopening; unknown dispatched cost survives restart',async()=>{
  const directory=mkdtempSync(join(resolve(process.env.TEMP),'model-admission-restart-')), database=join(directory,'calls.db');
  let store=openStore(database);
  try{
    start(store,{modelCalls:2});store.close();store=null;
    const result=spawnSync(process.execPath,[...process.execArgv,fileURLToPath(import.meta.url),'--crashfixture',database],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    store=openStore(database);const registration=registerModelAdmission({on(){return ()=>{};}},()=>store);
    const status=modelBudgetOverview(store,'main');assert.equal(status.chargedCalls,1);assert.equal(status.unknownCalls,1);
    assert.equal(status.unresolvedCalls,0);assert.equal(status.totalTokens,null);
    assert.equal(reserveModelCall(store,'main',options).ok,true);
    assert.equal(reserveModelCall(store,'main',options).code,'model_calls_exhausted');
    await registration.dispose();
  }finally{store?.close();rmSync(directory,{recursive:true,force:true});}
});
await test('unloading drains an active cancelled stream before closing its persistent ledger',async()=>{
  const store=openStore(':memory:'), controller=new AbortController();let hook,entered;
  try{
    start(store,{modelCalls:1});
    const registration=registerModelAdmission({on(_name,handler){hook=handler;return ()=>{};},agents:{get(){return {cancel(){controller.abort();}};}}},()=>store);
    const started=new Promise(resolve=>{entered=resolve;});
    const running=(async()=>{for await(const _chunk of hook({...options,signal:controller.signal},()=> (async function*(){
      entered();await new Promise(resolve=>controller.signal.addEventListener('abort',resolve,{once:true}));
      yield {type:'finish',reason:{kind:'aborted'}};
    })())){}})();
    await started;await registration.dispose();await running;
    assert.equal(modelBudgetOverview(store,'main').unknownCalls,1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM task_model_runtimes').get().n,0);
  }finally{store.close();}
});
await test('the actual Desktop RPC rejects a new model ceiling when host admission is unavailable',async()=>{
  const {dispatch}=await import('../plugins/dsh-redteam-results/lib/index.js');
  const store=openStore(':memory:');let dispatched=0;
  try{
    const ctx={tools:{guard(){}},sessions:{get(){return {header:{agentPreset:'pentest'}};}},agents:{get(){return {status:'idle',followup(){dispatched++;}};}}};
    await assert.rejects(dispatch(ctx,store,'task.start',{sessionId:'main',policy:{mode:'regular',budget:{toolCalls:1,modelCalls:1}}}),/准入钩子/);
    assert.equal(dispatched,0);assert.equal(readTaskPolicy(store,'main'),null);
  }finally{store.close();}
});
process.exitCode=failures?1:0;
