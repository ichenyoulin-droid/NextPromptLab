// Test fixture only. Rust has already set a throwaway CODEX_HOME and a fake model.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
if (process.env.NPL_ISOLATED !== 'yes') throw Error('Use nextprompt-check --verify');
const app=spawn('codex.exe',['app-server','--stdio'],{stdio:['pipe','pipe','ignore'],windowsHide:true});
let id=0;
const pending=new Map();
let turnDone;
const sourceFinished=new Promise(ok=>{turnDone=ok;});
const deadline=setTimeout(()=>{console.error('timeout');app.kill();process.exitCode=1;},35000);
function write(obj){app.stdin.write(JSON.stringify(obj)+'\n');}
function request(method,params,{signal}={}){
  if(!['initialize','thread/start','turn/start','thread/resume','thread/sample','thread/sample/cancel'].includes(method))
    throw Error('Unexpected request');
  const seq=++id;
  return new Promise((resolve,reject)=>{
    const abort=()=>{
      if(!pending.delete(seq))return;
      request('thread/sample/cancel',{requestId:seq}).catch(()=>{});
      reject(new Error('cancelled'));
    };
    if(signal?.aborted){reject(new Error('cancelled'));return;}
    signal?.addEventListener('abort',abort,{once:true});
    pending.set(seq,m=>{
      signal?.removeEventListener('abort',abort);
      if(m.error)reject(new Error(method+' error '+m.error.code));else resolve(m.result);
    });
    write({id:seq,method,params});
  });
}
const lines=createInterface({input:app.stdout});
lines.on('line',str=>{
  const m=JSON.parse(str);
  if(m.method==='turn/completed')turnDone(m.params);
  if(m.method && m.id!=null)write({id:m.id,error:{code:-32601,message:'Not supported by this fixture'}});
  if(!m.method && pending.has(m.id)){
    const done=pending.get(m.id);pending.delete(m.id);done(m);
  }
});
app.on('exit',()=>{
  for(const done of pending.values())done({error:{code:-1}});
  pending.clear();turnDone(null);
});
try{
  await request('initialize',{clientInfo:{name:'next_prompt_lab',version:'0.4.0'},capabilities:{experimentalApi:true}});
  write({method:'initialized',params:{}});
  const {thread, modelProvider}=await request('thread/start',{approvalPolicy:'never',sandbox:'read-only',ephemeral:false,
    baseInstructions:'Isolated fixture. Answer concisely in Chinese. Never use tools.',config:{web_search:'disabled'}});
  const {turn}=await request('turn/start',{threadId:thread.id,effort:'low',
    input:[{type:'text',text:'NPL_CASE_43: 请精简提示，下一步我会要求翻译成英文。'}]});
  const source=await sourceFinished;
  assert.equal(source?.threadId,thread.id);
  assert.equal(source?.turn.id,turn.id);
  assert.equal(source?.turn.status,'completed');
  const calls=[];
  const released=[];
  const manager={
    getAuthMethod:()=> 'apikey', // synthetic loopback provider configured by the test runner
    getFollowUpContext:()=>({modelProvider}),
    getLatestTurnId:()=>source.turn.id,
    getCachedConversationMetadata:()=>({historyAttached:true,latestTurnId:source.turn.id}),
    subscribe:()=>({[Symbol.dispose](){}}),
    sendRequest(method,p,options){
      assert.ok(['thread/resume','thread/sample'].includes(method));
      assert.equal(p.threadId,thread.id);
      if(method==='thread/sample'){
        assert.equal(p.expectedTurnId,turn.id);
        assert.equal(p.disableMcp,true);
        assert.equal(p.turnTrigger,'composer_predictions');
        assert.equal(p.threadSource,'composer_predictions');
        assert.equal(p.responsesapiClientMetadata.prediction_source_thread_id,thread.id);
        assert.equal(p.responsesapiClientMetadata.prediction_source_turn_id,turn.id);
        assert.equal(p.responsesapiClientMetadata.prediction_trigger,'live');
        assert.equal(options.coalesce,false);
        assert.equal(options.priority,'background');
      }
      calls.push(method);
      const rpc=request(method,p,options);
      Object.defineProperty(rpc,Symbol.dispose,{value(){released.push(method);}});
      return rpc;
    }
  };
  const runtimeSource=readFileSync(new URL('../runtime/cockpit/predictions.js',import.meta.url),'utf8');
  const page={
    __cockpitEnhancements:{nativePredictions:true,apiKeyAuthVerified:true,apiService:false},
    crypto:{randomUUID:()=> 'isolated-sample'},
    addEventListener(){},removeEventListener(){},
    electronBridge:{sendMessageFromView(){throw Error('Legacy bridge must not be used');}}
  };
  runInNewContext(runtimeSource,{window:page,Symbol,DOMException,AbortController,setTimeout,clearTimeout});
  const api=page.__cockpitNativePredictions;
  assert.equal(api.runtime.register({managerForHost:()=>manager,nativeEnabled:()=>true,sampleViaManager:true}),true);
  assert.equal(api.setReady(true),true);
  const service=api.runtime.serviceFor({},'local');
  assert.equal(await service.isEnabledByRemoteConfig(),true);
  const target={hostId:'local',threadId:thread.id,latestTurnId:turn.id,generationTrigger:'live'};
  const one=service.requestUserMessagePrediction(target);
  const two=service.requestUserMessagePrediction({...target,generationTrigger:'catch_up'});
  assert.equal(one,two);
  const item=await one;
  assert.equal(item?.text,'翻译成英文。',JSON.stringify({calls,status:api.runtime.status()}));
  assert.equal(item.sourceTurnId,turn.id);
  assert.ok(item.responseId);
  const hit=await service.requestUserMessagePrediction(target);
  assert.equal(hit?.responseId,item.responseId);
  assert.deepEqual(calls,['thread/resume','thread/sample']);
  assert.equal(api.runtime.status().inFlight,0);
  assert.deepEqual(released,['thread/resume','thread/sample']);
  api.runtime.dispose();
  assert.deepEqual(released,['thread/resume','thread/sample']);
  console.log('native-service=proxy resume=1 sample=1 duplicates=0 cache=hit result='+item.text);
} finally {
  clearTimeout(deadline);
  app.stdin.end();
  setTimeout(()=>{if(app.exitCode===null)app.kill()},1500).unref();
}
