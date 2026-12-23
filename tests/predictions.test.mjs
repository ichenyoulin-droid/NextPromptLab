// Adapted from jlcodes99/cockpit-tools v1.6.6 predictions-rpc.test.ts.
// CC BY-NC-SA 4.0. The fixture supplies a normal request manager, never an Electron renderer.
import assert from 'node:assert/strict';
import test from 'node:test';
import {createPredictionService} from '../predictions.mjs';
const target = { hostId: 'local', threadId: 'thread', latestTurnId: 'turn', generationTrigger: 'live' };
const result = { responseId: 'response', sourceTurnId: 'turn', text: '{"suggestion":"Show the diff"}' };

function renderer({timeoutMs} = {}) {
  const calls = [];
  const sample = Promise.withResolvers();
  let released = 0;
  const state = {auth:'apikey', provider:'custom', enabled:true, attached:true,
    latest:target.latestTurnId, metadata:{}, context:{}, resume:{}};
  const manager = {
    getAuthMethod: () => state.auth,
    getFollowUpContext: () => ({modelProvider:state.provider, ...state.context}),
    getLatestTurnId: () => state.latest,
    getCachedConversationMetadata: () => ({
      latestTurnId:state.latest,historyAttached:state.attached,...state.metadata
    }),
    sendRequest(method, params, options) {
      calls.push({ method, params, options });
      if (method === 'thread/resume') return {
        model: 'current-model', modelProvider: state.provider,
        thread: { id: target.threadId, status: { type: 'idle' } },
        ...state.resume,
      };
      if (method !== 'thread/sample' || 'requestId' in options) throw Error('Unexpected manager request');
      return Object.assign(sample.promise, { [Symbol.dispose]() { released++; } });
    },
  };
  const service=createPredictionService({manager,isEnabled:()=>state.enabled,timeoutMs});
  const request = (overrides = {}) => service.requestUserMessagePrediction({ ...target, ...overrides });
  return {request,calls,state,sample,runtime:service,manager,released:()=>released,notify:service.notify};
}

// Upstream case 1, minus proprietary desktop metadata.
test('unified desktop uses the manager once for concurrent live and catch-up samples', async () => {
  const env = renderer();
  const pending = env.request();
  assert.equal(env.request({ generationTrigger: 'catch_up' }), pending);
  env.sample.resolve(result);
  assert.equal((await pending).text, 'Show the diff');
  assert.equal((await env.request()).responseId, result.responseId);
  assert.deepEqual(env.calls.map(call => call.method), ['thread/resume', 'thread/sample']);
  const { params, options } = env.calls[1];
  assert.equal(params.threadId, target.threadId);
  assert.equal(params.expectedTurnId, target.latestTurnId);
  assert.equal(params.disableMcp, true);
  assert.deepEqual(Object.keys(params).sort(),['disableMcp','effort','expectedTurnId','prompt','threadId']);
  assert.equal(options.coalesce, false);
  assert.equal(options.priority, 'background');
  assert.equal('requestId' in options, false);
  assert.equal(env.released(), 1);
});

test('a new turn releases the pending RPC, discards late results and sends no guessed cancellation ID', async () => {
  const env = renderer();
  const pending = env.request();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.calls.at(-1)?.method, 'thread/sample');
  env.notify({ method: 'turn/started', params: { threadId: 'other' } });
  assert.equal(env.released(), 0);
  env.notify({ method: 'turn/started', params: { threadId: target.threadId } });
  assert.equal(await pending, null);
  env.sample.resolve(result);
  assert.equal(env.released(), 1);
  assert.equal(env.runtime.status().completed, 0);
  assert.equal(env.runtime.status().inFlight, 0);
  assert.deepEqual(env.calls.map(call => call.method), ['thread/resume', 'thread/sample']);
});

test('a failed manager sample never retries using the bridge or on refocus', async () => {
  const env = renderer();
  const pending = env.request();
  await new Promise(resolve => setImmediate(resolve));
  env.sample.reject(Error('Unavailable'));
  assert.equal(await pending, null);
  assert.equal(await env.request(), null);
  assert.equal(env.calls.length, 2);
  assert.equal(env.released(), 1);
});

test('manager transport respects native preference, local history and API route checks', async () => {
  const env = renderer();
  assert.equal(await env.request({ hostId: 'remote' }), null);
  env.state.enabled = false;
  assert.equal(await env.request(), null);
  env.state.enabled = true;
  env.state.attached = false;
  assert.equal(await env.request(), null);
  env.state.attached = true;
  env.state.auth = 'chatgpt';
  assert.equal(await env.request(), null);
  assert.equal(env.calls.length, 0);
  env.state.auth='apikey';
  env.state.resume.modelProvider='another';
  assert.equal(await env.request(), null);
  assert.deepEqual(env.calls.map(call => call.method), ['thread/resume']);
});

test('disposing the service cancels a pending sample and releases it exactly once',async()=>{
  const env = renderer();
  const pending = env.request();
  await new Promise(resolve => setImmediate(resolve));
  env.runtime.dispose();
  assert.equal(env.runtime.status().ready, false);
  assert.equal(await pending, null);
  assert.equal(env.released(), 1);
});

for(const [name,change] of Object.entries({
  'side conversation':{context:{sideConversation:true}},
  'closed subagent':{context:{isClosedSubagent:true}},
  'temporary thread':{context:{ephemeral:true}},
  'plan mode':{context:{latestCollaborationMode:{mode:'plan'}}},
  'not the owner':{metadata:{streamRole:{role:'follower'}}},
  'stale thread':{latest:'old'},
  'running':{metadata:{status:'running'}},
  'new active turn':{metadata:{activeTurnId:'active'}}
})){
  test('no sample: '+name,async()=>{
    const env=renderer();Object.assign(env.state,change);
    assert.equal(await env.request(),null);assert.equal(env.calls.length,0);
  });
}

for(const name of ['account/updated','provider/changed','thread/deleted']){
  test(name+' cancels the matching request',async()=>{
    const env=renderer(), task=env.request();
    await new Promise(r=>setImmediate(r));
    env.notify({method:name,params:{threadId:target.threadId}});
    assert.equal(await task,null);
    assert.equal(env.calls[1].options.signal.aborted,true);
    assert.equal(env.released(),1);
  });
}
test('no late result after the provider changes or the source turn becomes old',async()=>{
  for(const change of [{provider:'other'},{latest:'other'},{enabled:false},{auth:'chatgpt'}]){
    const env=renderer(), task=env.request();
    await new Promise(r=>setImmediate(r));
    Object.assign(env.state,change);env.sample.resolve(result);
    assert.equal(await task,null);
    assert.equal(env.released(),1);
  }
});
test('scope checks also apply to cache hits, without a second sample',async()=>{
  const env=renderer();env.sample.resolve(result);assert.ok(await env.request());
  env.state.auth='chatgpt';assert.equal(await env.request(),null);
  env.state.auth='apikey';env.state.provider='different';assert.equal(await env.request(),null);
  env.state.provider='custom';env.state.latest='next';assert.equal(await env.request(),null);
  assert.equal(env.calls.length,2);
});
test('cache read that stalls also times out',async()=>{
  const env=renderer({timeoutMs:40});env.sample.resolve(result);
  assert.ok(await env.request());
  env.manager.getLatestTurnId=()=>new Promise(()=>{});
  assert.equal(await env.request(),null);
  assert.equal(env.runtime.status().inFlight,0);
});
test('cancel even if transport ignores AbortSignal',async()=>{
  const env=renderer({timeoutMs:40});assert.equal(await env.request(),null);
  assert.equal(env.released(),1);
  assert.equal(env.runtime.status().inFlight,0);
});
test('invalid source, oversized, empty and malformed results are never suggestions',async()=>{
  for(const change of [{sourceTurnId:'other'},{responseId:''},{text:'{'},{text:'{"suggestion":null}'},
    {text:'{"suggestion":"bad","another":true}'},{text:'{"suggestion":"\\u202eabc"}'},
    {text:JSON.stringify({suggestion:'很'.repeat(201)})}]){
    const env=renderer();env.sample.resolve({...result,...change});
    assert.equal(await env.request(),null);
    assert.equal(await env.request(),null);
    assert.equal(env.calls.length,2);
  }
});
test('deduplication is bounded to the last 64 completed turns',async()=>{
  const env=renderer();
  env.manager.sendRequest=(method,p)=>{
    env.calls.push(method);
    return method==='thread/resume' ? {thread:{id:target.threadId,status:{type:'idle'}},
      model:'model',modelProvider:env.state.provider} : {...result,sourceTurnId:p.expectedTurnId};
  };
  const issue=async id=>{env.state.latest=id;assert.ok(await env.request({latestTurnId:id}));};
  for(let i=0;i<65;i++)await issue('turn-'+i);
  await issue('turn-1');assert.equal(env.calls.length,130);
  await issue('turn-0');assert.equal(env.calls.length,132);
});
