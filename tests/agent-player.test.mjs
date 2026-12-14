// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentHttpClient, AgentClientError, AGENT_LIMITS, createReferencePolicy, runAgent, runAgentPair, validateAgentCommand } from '../tools/agent-player.mjs';
import { runAgentMatchmakingSmoke } from '../tools/smoke-agent-matchmaking.mjs';
import { MemoryStore, LobbyController, RoomController, handleApi } from '../deploy/room.mjs';

const CODE = 'ABCDEFGH';
const TOKEN = 'c'.repeat(64);
const SELF = 'seat-bravo';

function entity(id, kind, x, y, extra = {}) {
  return { id, kind, ownerId:SELF, team:7, x, y, hp:100, maxHp:100, complete:true, order:null, queue:[], ...extra };
}

function snapshot(extra = {}) {
  return {
    protocol:1, tick:0, tickRate:20, phase:'playing', width:1280, height:800, remainingTicks:9600, result:null,
    self:{playerId:SELF,team:7,food:120,timber:160,mobileCount:4,queuedMobileCount:0,mobileCap:24,buildingCount:1,buildingCap:12,lastAppliedSeq:0,lastQueuedSeq:0},
    players:[{id:SELF,name:'AGENT Fixture',team:7,bot:false,participantKind:'agent'},{id:'another-seat',name:'Declared human',team:9,bot:false,participantKind:'human'}],
    entities:[entity('hall-bravo','hall',1120,400),entity('worker-one','worker',1046,348),entity('worker-two','worker',1032,400),entity('worker-three','worker',1046,452),entity('squad-bravo','spear',1000,402)],
    deposits:[{id:'public-own-food',kind:'food',x:1050,y:205,remaining:2500},{id:'public-own-timber',kind:'timber',x:1140,y:625,remaining:2500},{id:'public-fog-food',kind:'food',x:230,y:205,remaining:null}],
    sites:[{id:'crossing-north',x:640,y:176,ownerTeam:null},{id:'crossing-middle',x:640,y:400,ownerTeam:null},{id:'crossing-south',x:640,y:624,ownerTeam:null}],
    vision:[{x:1120,y:400,radius:250}],commandResults:[],...extra,
  };
}

function room(view = snapshot(), extra = {}) {
  return {ok:true,code:CODE,playerId:SELF,epoch:1,phase:'playing',participantKind:'agent',allowAgents:true,visibility:'private',snapshot:view,...extra};
}

function json(body, status = 200, headers = {}) {
  return Response.json(body,{status,headers});
}

function fixture({ handler, initial = snapshot(), finishAfterState = false } = {}) {
  let time = 100_000, stateReads = 0;
  const calls = [], sleeps = [];
  let view = structuredClone(initial);
  const ledger = new Map();
  const hiddenWorld = { privateEntity:{id:'hidden-sentinel',ownerId:'another-seat'}, adminSecret:'server-secret-sentinel' };
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    const call = {path,body,text:init.body,headers:init.headers,redirect:init.redirect};
    calls.push(call);
    if (handler) {
      const override = await handler(call,{calls,view,ledger,hiddenWorld,setView:(next)=>{view=next;}});
      if (override) return override;
    }
    if (['/api/search','/api/create','/api/join'].includes(path)) return json(room(view),200,{'set-cookie':`rts_${CODE}=${TOKEN}; Path=/api; HttpOnly; SameSite=Strict`});
    if (path==='/api/state') {
      stateReads++; view.tick+=10;
      if (finishAfterState) { view.phase='finished';view.result={winnerTeam:7,reason:'score',tick:view.tick}; }
      return json(room(view,finishAfterState?{phase:'ended',terminalReason:'score'}:{}));
    }
    if (path==='/api/command') {
      if (!ledger.has(body.seq)) {
        ledger.set(body.seq,call.text);
        view.self.lastQueuedSeq=body.seq;
        view.self.lastAppliedSeq=body.seq;
        if(body.command.kind==='train')view.self.food-=30;
        view.commandResults.push({seq:body.seq,ok:true});
      }
      return json(room(view,{accepted:true,seq:body.seq}));
    }
    if (path==='/api/leave') return json(room(view,{phase:'ended',terminalReason:'player_left',left:true}),200,{'set-cookie':`rts_${CODE}=; Path=/api; Max-Age=0`});
    throw new Error('unexpected fixture path');
  };
  const sleep = async(ms)=>{sleeps.push(ms);time+=ms;};
  return {fetchImpl,now:()=>time,sleep,calls,sleeps,get view(){return view;},get stateReads(){return stateReads;}};
}

test('external client declares AGENT, resumes the same kind and uses the server-assigned seat', async()=>{
  const f=fixture();
  const client=new AgentHttpClient({...f,baseUrl:'http://localhost:8080',name:'Fixture'});
  await client.connect({mode:'search'});
  await client.reconnect();
  assert.equal(client.name,'AGENT Fixture');
  assert.equal(client.playerId,SELF);
  for(const call of f.calls){
    assert.equal(call.body.participantKind,'agent');
    assert.equal(call.body.allowAgents,true);
    assert.match(call.body.name,/^AGENT /);
    assert.equal(call.redirect,'error','credentials may not follow redirects');
  }
  assert.match(f.calls[1].headers.Cookie,/^rts_ABCDEFGH=/);
  assert.equal(client.observe().players.find(player=>player.id===SELF).bot,false);
  assert.equal(JSON.stringify(client).includes(TOKEN),false);
  await client.leave();
});

test('policy observations contain only filtered public data and cannot mutate client state', async()=>{
  const f=fixture({finishAfterState:true});
  let observations=0;
  const policy=(view,context)=>{
    observations++;
    assert.equal(context.playerId,SELF);
    assert.ok(Object.isFrozen(view)&&Object.isFrozen(view.self)&&Object.isFrozen(view.entities));
    assert.equal(JSON.stringify(view).includes('hidden-sentinel'),false);
    assert.equal(JSON.stringify(view).includes('server-secret-sentinel'),false);
    assert.equal('cookies' in context,false);
    assert.throws(()=>{view.self.food=9999;},TypeError);
    assert.equal(view.deposits.find(deposit=>deposit.id==='public-fog-food').remaining,null);
    return [];
  };
  const report=await runAgent({...f,policy});
  assert.equal(report.outcome,'completed');
  assert.equal(observations,1);
  assert.equal(report.externalAgentSessionsControlled,1);
  assert.equal(report.builtInBotSessionsControlled,0);
  assert.equal(report.independentHumanParticipants,0);
  assert.deepEqual(report.observedDeclaredParticipants,{agents:1,humanDeclarations:1,builtInBots:0,independentHumansVerified:0});
  assert.equal(report.cleanup.confirmed,true);
  assert.equal(JSON.stringify(report).includes(TOKEN),false);
});

test('commands are limited to owned selections and visible enemy targets',()=>{
  const view=snapshot();
  assert.throws(()=>validateAgentCommand(view,{kind:'attack',unitIds:['squad-bravo'],targetId:'hidden-sentinel'}),error=>error.code==='policy_target_not_visible');
  assert.throws(()=>validateAgentCommand(view,{kind:'move',unitIds:['enemy-owned'],x:500,y:400}),error=>error.code==='policy_not_your_unit');
  assert.throws(()=>validateAgentCommand(view,{kind:'move',unitIds:Array(25).fill('squad-bravo'),x:500,y:400}),error=>error.code==='invalid_policy_selection');
  assert.throws(()=>validateAgentCommand(view,{kind:'move',unitIds:['squad-bravo'],x:Infinity,y:400}),error=>error.code==='invalid_policy_position');
  view.entities.push(entity('visible-rival','spear',950,400,{ownerId:'another-seat',team:9}));
  assert.equal(validateAgentCommand(view,{kind:'attack',unitIds:['squad-bravo'],targetId:'visible-rival'}).targetId,'visible-rival');
});

test('ambiguous command delivery retries the identical sequence and body without a second charge',async()=>{
  let lost=false;
  const f=fixture({handler:(call,server)=>{
    if(call.path==='/api/command'&&!lost){
      lost=true;
      server.ledger.set(call.body.seq,call.text);
      server.view.self.food-=30;
      server.view.self.lastQueuedSeq=call.body.seq;
      throw new TypeError('simulated lost response with private details that must not escape');
    }
  }});
  const client=new AgentHttpClient({...f});
  await client.connect();
  await client.command({kind:'train',buildingId:'hall-bravo',unitKind:'worker'});
  const sent=f.calls.filter(call=>call.path==='/api/command');
  assert.equal(sent.length,2);
  assert.equal(sent[0].text,sent[1].text);
  assert.equal(sent[0].body.seq,1);
  assert.equal(f.view.self.food,90);
  assert.equal(client.stats().acceptedCommands,1);
  assert.equal(client.stats().retriedRequests,1);
  assert.equal(client.stats().pendingCommandUncertain,false);
  await client.leave();
});

test('concurrent callers serialize command submission and resume above last queued sequence',async()=>{
  const initial=snapshot();initial.self.lastQueuedSeq=8;initial.self.lastAppliedSeq=7;
  let releaseFirst,started;
  const firstStarted=new Promise(resolvePromise=>{started=resolvePromise;});
  const hold=new Promise(resolvePromise=>{releaseFirst=resolvePromise;});
  const f=fixture({initial,handler:async(call)=>{if(call.path==='/api/command'&&call.body.seq===9){started();await hold;}}});
  const client=new AgentHttpClient({...f});await client.connect();
  const one=client.command({kind:'move',unitIds:['squad-bravo'],x:700,y:400});
  const two=client.command({kind:'stop',unitIds:['squad-bravo']});
  await firstStarted;
  assert.equal(f.calls.filter(call=>call.path==='/api/command').length,1);
  releaseFirst();await Promise.all([one,two]);
  assert.deepEqual(f.calls.filter(call=>call.path==='/api/command').map(call=>call.body.seq),[9,10]);
  await client.leave();
});

test('state snapshots and lifecycle cannot regress after a delayed response',async()=>{
  const initial=snapshot({tick:40});
  let read=0;
  const f=fixture({initial,handler:(call)=>{
    if(call.path==='/api/state'){
      read++;
      return json(room(snapshot({tick:read===1?20:40}),read===2?{phase:'waiting'}:{}));
    }
  }});
  const client=new AgentHttpClient({...f});await client.connect();
  await client.readState();assert.equal(client.observe().tick,40);
  await client.readState();assert.equal(client.phase,'playing');
  await client.leave();
});

test('429 respects Retry-After before retrying and does not broaden agent consent',async()=>{
  let limited=false;
  const f=fixture({handler:(call)=>{
    if(call.path==='/api/search'&&!limited){limited=true;return json({ok:false,error:'rate_limited'},429,{'retry-after':'2'});}
  }});
  const client=new AgentHttpClient({...f});await client.connect();
  assert.equal(f.sleeps.reduce((sum,ms)=>sum+ms,0),2000);
  const searches=f.calls.filter(call=>call.path==='/api/search');
  assert.equal(searches.length,2);
  assert.equal(searches[0].text,searches[1].text);
  assert.equal(searches[1].body.participantKind,'agent');
  assert.equal(searches[1].body.allowAgents,true);
  await client.leave();
});

test('request budget preserves a cleanup request and stops normal polling',async()=>{
  const f=fixture();
  const report=await runAgent({...f,maxRequests:5,maxDurationMs:10_000,policy:()=>[]});
  assert.equal(report.outcome,'request_budget_exhausted');
  assert.ok(report.requests<=5);
  assert.equal(f.calls.at(-1).path,'/api/leave');
  assert.equal(report.cleanup.confirmed,true);
});

test('duration budget and policy decision limits still clean up the owned seat',async()=>{
  const timed=fixture();
  const report=await runAgent({...timed,maxDurationMs:1000,policy:()=>[]});
  assert.equal(report.outcome,'duration_limit');
  assert.equal(report.cleanup.confirmed,true);
  const excessive=fixture();
  const rejected=await runAgent({...excessive,policy:()=>Array(5).fill({kind:'stop',unitIds:['squad-bravo']})});
  assert.equal(rejected.error,'policy_decision_limit');
  assert.equal(excessive.calls.some(call=>call.path==='/api/command'),false);
  assert.equal(rejected.cleanup.confirmed,true);
});

test('a failed allocation is not blindly retried and errors never print transport secrets',async()=>{
  let calls=0;
  const report=await runAgent({fetchImpl:async()=>{calls++;throw new Error(`transport failed ${TOKEN}`);},maxRequests:8});
  assert.equal(calls,1);
  assert.equal(report.error,'transport_error');
  assert.equal(report.cleanup.attempted,false);
  assert.equal(report.cleanup.confirmed,false);
  assert.equal(report.allocationOutcomeUnknown,true);
  assert.equal(JSON.stringify(report).includes(TOKEN),false);
});

test('an uncertain command stops new orders and reserves bounded cleanup',async()=>{
  const f=fixture({handler:(call)=>{if(call.path==='/api/command')throw new Error('connection reset');}});
  const client=new AgentHttpClient({...f,maxRetries:1,maxRequests:8});await client.connect();
  const command={kind:'stop',unitIds:['squad-bravo']};
  await assert.rejects(()=>client.command(command),error=>error.ambiguous===true);
  await assert.rejects(()=>client.command(command),error=>error.code==='command_outcome_unknown');
  const attempts=f.calls.filter(call=>call.path==='/api/command');
  assert.equal(attempts.length,2);
  assert.equal(attempts[0].text,attempts[1].text);
  assert.equal(client.stats().pendingCommandUncertain,true);
  assert.equal((await client.leave()).confirmed,true);
});

test('reference policy gathers, builds, trains, captures and fights from arbitrary-seat snapshots',()=>{
  const initial=snapshot();
  const first=createReferencePolicy()(initial,{playerId:SELF});
  assert.ok(first.some(command=>command.kind==='build'));
  assert.ok(first.some(command=>command.kind==='gather'));
  assert.ok(first.every(command=>{validateAgentCommand(initial,command);return true;}));
  const developed=snapshot();
  developed.entities.push(entity('production-bravo','barracks',980,500));
  for(const worker of developed.entities.filter(item=>item.kind==='worker'))worker.order={kind:'gather',targetId:'public-own-food'};
  developed.self.food=300;developed.self.timber=300;
  const strategy=createReferencePolicy();
  const orders=strategy(developed,{playerId:SELF});
  assert.ok(orders.some(command=>command.kind==='train'));
  assert.ok(orders.some(command=>command.kind==='move'&&command.unitIds.includes('squad-bravo')));
  const battle=snapshot({tick:100});
  battle.entities.push(entity('visible-opponent','spear',920,400,{ownerId:'another-seat',team:9}));
  battle.entities.push(entity('production-bravo','barracks',980,500));
  for(const worker of battle.entities.filter(item=>item.kind==='worker'))worker.order={kind:'gather',targetId:'public-own-food'};
  const attacks=strategy(battle,{playerId:SELF});
  assert.ok(attacks.some(command=>command.kind==='attack'&&command.targetId==='visible-opponent'));
  assert.ok(attacks.length<=AGENT_LIMITS.maxCommandsPerDecision);
  assert.ok(attacks.every(command=>{validateAgentCommand(battle,command);return true;}));
});

test('legacy or inconsistent servers cannot silently admit an unlabeled agent',async()=>{
  const f=fixture({handler:(call)=>{
    if(call.path==='/api/search')return json(room(snapshot(),{participantKind:undefined,allowAgents:undefined}),200,{'set-cookie':`rts_${CODE}=${TOKEN}; Path=/api; HttpOnly`});
  }});
  const report=await runAgent({...f});
  assert.equal(report.error,'agent_declaration_not_confirmed');
  assert.equal(report.cleanup.confirmed,true);
  assert.equal(f.calls.filter(call=>call.path==='/api/command').length,0);
  assert.throws(()=>new AgentHttpClient({baseUrl:'https://user:password@example.com'}),AgentClientError);
  assert.throws(()=>new AgentHttpClient({maxRequests:AGENT_LIMITS.hardMaxRequests+1}),AgentClientError);
});

test('ambiguous command delivery stays unknown if retry backoff exhausts duration',async()=>{
  let tick=100_000;
  const f=fixture({handler:call=>{
    if(call.path==='/api/command'){tick+=900;throw new Error('reply lost after acceptance');}
  }});
  const client=new AgentHttpClient({...f,now:()=>tick,sleep:async ms=>{tick+=ms;},maxDurationMs:1000});
  await client.connect();
  await assert.rejects(client.command({kind:'stop',unitIds:['squad-bravo']}),error=>error.code==='duration_limit'&&error.ambiguous);
  assert.equal(client.stats().pendingCommandUncertain,true);
  assert.equal(client.stats().rejectedCommands,0);
  await assert.rejects(client.command({kind:'stop',unitIds:['squad-bravo']}),error=>error.code==='command_outcome_unknown');
  assert.equal(f.calls.filter(call=>call.path==='/api/command').length,1);
  assert.equal((await client.leave()).confirmed,true);
});

test('a later 429 cannot erase earlier unknown command acceptance',async()=>{
  let attempts=0;
  const f=fixture({handler:call=>{
    if(call.path==='/api/command'){
      if(++attempts===1)throw new Error('reply lost');
      return json({ok:false,error:'rate_limited'},429,{'retry-after':'1'});
    }
  }});
  const client=new AgentHttpClient({...f,maxRetries:1});await client.connect();
  await assert.rejects(client.command({kind:'stop',unitIds:['squad-bravo']}),error=>error.status===429&&error.ambiguous);
  assert.equal(client.stats().pendingCommandUncertain,true);
  assert.equal(client.stats().rejectedCommands,0);
  const attemptsSent=f.calls.filter(call=>call.path==='/api/command');
  assert.equal(attemptsSent[0].text,attemptsSent[1].text);
  await assert.rejects(client.command({kind:'stop',unitIds:['squad-bravo']}),error=>error.code==='command_outcome_unknown');
  assert.equal((await client.leave()).confirmed,true);
});

test('runner preserves an ambiguous 400 diagnostic instead of skipping to a new command',async()=>{
  let attempts=0,decisions=0;
  const f=fixture({handler:call=>{
    if(call.path==='/api/command'){
      if(++attempts===1)throw new Error('command response lost');
      return json({ok:false,error:'target_not_visible'},400);
    }
  }});
  const report=await runAgent({...f,maxRetries:1,policy:()=>{decisions++;return [{kind:'stop',unitIds:['squad-bravo']}];}});
  assert.equal(report.outcome,'error');
  assert.equal(report.error,'target_not_visible');
  assert.equal(report.pendingCommandUncertain,true);
  assert.equal(report.rejectedCommands,0);
  assert.equal(decisions,1);
  assert.equal(attempts,2);
  assert.equal(report.cleanup.confirmed,true);
  const sent=f.calls.filter(call=>call.path==='/api/command');
  assert.equal(sent[0].text,sent[1].text);

  const ordinary=fixture({finishAfterState:true,handler:call=>{
    if(call.path==='/api/command')return json({ok:false,error:'target_not_visible'},400);
  }});
  const continued=await runAgent({...ordinary,policy:()=>[{kind:'stop',unitIds:['squad-bravo']}]});
  assert.equal(continued.outcome,'completed','a definitive ordinary400 can still be skipped');
  assert.equal(continued.pendingCommandUncertain,false);
  assert.equal(continued.rejectedCommands,1);
});

test('HTML gateway errors leave command delivery and admission uncertain',async()=>{
  const f=fixture({handler:call=>{
    if(call.path==='/api/command')return new Response('<h1>Bad gateway</h1>',{status:502,headers:{'content-type':'text/html'}});
  }});
  const client=new AgentHttpClient({...f,maxRetries:0});await client.connect();
  await assert.rejects(client.command({kind:'stop',unitIds:['squad-bravo']}),error=>error.code==='invalid_server_response'&&error.ambiguous);
  assert.equal(client.stats().pendingCommandUncertain,true);
  assert.equal(client.stats().rejectedCommands,0);
  assert.equal((await client.leave()).confirmed,true);
  const report=await runAgent({fetchImpl:async()=>new Response('Gateway unavailable',{status:503}),maxRetries:0});
  assert.equal(report.allocationOutcomeUnknown,true);
  assert.equal(report.cleanup.confirmed,false);
});

test('an accepted command with a mismatched authority response cannot clear pending uncertainty',async()=>{
  const f=fixture({handler:call=>{
    if(call.path==='/api/command')return json(room(snapshot(),{accepted:true,seq:call.body.seq,epoch:2}));
  }});
  const client=new AgentHttpClient({...f});await client.connect();
  await assert.rejects(client.command({kind:'stop',unitIds:['squad-bravo']}),error=>error.code==='unexpected_authority_epoch'&&error.ambiguous);
  assert.equal(client.stats().pendingCommandUncertain,true);
  assert.equal(client.stats().acceptedCommands,0);
  assert.equal(client.stats().rejectedCommands,0);
  await assert.rejects(client.command({kind:'stop',unitIds:['squad-bravo']}),error=>error.code==='command_outcome_unknown');
  assert.equal((await client.leave()).confirmed,true);
});

test('SDK caps concurrent queued commands and captures each requested command before mutation',async()=>{
  let release,started;
  const hold=new Promise(resolvePromise=>{release=resolvePromise;});
  const firstStarted=new Promise(resolvePromise=>{started=resolvePromise;});
  const f=fixture({handler:async call=>{if(call.path==='/api/command'&&call.body.seq===1){started();await hold;}}});
  const client=new AgentHttpClient({...f});await client.connect();
  const commands=[];
  const mutable={kind:'move',unitIds:['squad-bravo'],x:700,y:400};
  for(let i=0;i<AGENT_LIMITS.maxQueuedCommands;i++)commands.push(client.command(mutable));
  mutable.x=2;
  await firstStarted;
  await assert.rejects(client.command(mutable),error=>error.code==='agent_command_queue_full');
  assert.equal(f.calls.filter(call=>call.path==='/api/command').length,1);
  release();await Promise.all(commands);
  const sent=f.calls.filter(call=>call.path==='/api/command');
  assert.equal(sent.length,AGENT_LIMITS.maxQueuedCommands);
  assert.ok(sent.every(call=>call.body.command.x===700));
  assert.deepEqual(sent.map(call=>call.body.seq),[1,2,3,4,5,6,7,8]);
  await client.leave();
});

test('a timed-out policy ends the run without overlapping another provider call',async()=>{
  const f=fixture();
  let invocations=0,signal;
  const policy=(_view,context)=>{invocations++;signal=context.signal;return new Promise(()=>{});};
  const report=await runAgent({...f,policy,decisionTimeoutMs:100});
  assert.equal(report.error,'policy_timeout');
  assert.equal(invocations,1);
  assert.equal(signal.aborted,true);
  assert.equal(report.cleanup.confirmed,true);
  assert.equal(f.calls.some(call=>call.path==='/api/command'),false);
});

function liveApiFixture(){
  let time=100_000;
  const lobby=new LobbyController(new MemoryStore());
  const rooms=Array.from({length:4},()=>new RoomController(new MemoryStore()));
  const calls=[];
  return {
    now:()=>time,
    sleep:async ms=>{time+=ms;},
    fetchImpl:async(url,init)=>{
      calls.push({path:new URL(url).pathname,body:init.body?JSON.parse(init.body):null});
      return handleApi(new Request(url,init),{lobby,getRoom:slot=>rooms[slot],now:()=>time});
    },calls,
  };
}

test('isolated local smoke checks human OFF rejection and agent ON public pairing through actual API',async()=>{
  const f=liveApiFixture();
  const report=await runAgentMatchmakingSmoke({...f,baseUrl:'http://127.0.0.1:8080'});
  assert.equal(report.outcome,'passed',JSON.stringify(report));
  assert.equal(report.independentHumanParticipants,0);
  assert.equal(report.automatedHumanDeclaredSeats,2);
  assert.equal(report.externalAgentSeatsAdmitted,1);
  assert.equal(report.rejectedAgentProbeRequests,1);
  assert.equal(report.cleanup.confirmed,true);
  assert.ok(report.requests<=40);
  assert.ok(f.calls.some(call=>call.path==='/api/search'&&call.body.participantKind==='human'));
  assert.ok(report.elapsedMs>=60_000,'the admission cooldown is honored');
});

test('remote smoke confines all synthetic human declarations to known private rooms',async()=>{
  const f=liveApiFixture();
  const report=await runAgentMatchmakingSmoke({...f,baseUrl:'https://game.example'});
  assert.equal(report.outcome,'passed',JSON.stringify(report));
  assert.equal(report.coverage,'remote_owned_private_rooms');
  assert.equal(report.independentHumanParticipants,0);
  assert.equal(report.automatedHumanDeclaredSeats,1);
  assert.equal(report.externalAgentSeatsAdmitted,2);
  assert.equal(report.cleanup.confirmed,true);
  assert.ok(report.requests<=40);
  assert.equal(f.calls.some(call=>call.path==='/api/search'),false);
  assert.ok(f.calls.filter(call=>call.path==='/api/create').every(call=>call.body.visibility==='private'));
});

test('smoke never claims cleanup after a server error leaves allocation unknown without a cookie',async()=>{
  for(const response of [json({ok:false,error:'server_error'},500),new Response('Bad gateway',{status:502})]){
    const report=await runAgentMatchmakingSmoke({baseUrl:'https://game.example',fetchImpl:async()=>response});
    assert.equal(report.outcome,'failed');
    assert.equal(report.requests,1);
    assert.equal(report.allocationOutcomeUnknown,true);
    assert.equal(report.cleanup.confirmed,false);
  }
});

test('consent smoke applies its bounded timeout to raw human and agent requests',async()=>{
  assert.equal(AGENT_LIMITS.requestTimeoutMs,5000);
  for(const value of [99,5001,1.5])await assert.rejects(runAgentMatchmakingSmoke({requestTimeoutMs:value}),error=>error.code==='invalid_request_timeout');
  for(const blockedPath of ['/api/create','/api/join']){
    const f=liveApiFixture();
    let timedOut=false;
    // Keep this fixture's event loop live while observing AbortSignal.timeout.
    const keepAlive=setTimeout(()=>{},2000);
    try{
      const report=await runAgentMatchmakingSmoke({...f,baseUrl:'https://game.example',requestTimeoutMs:100,fetchImpl:async(url,init)=>{
        if(new URL(url).pathname===blockedPath){
          await new Promise((resolvePromise,reject)=>{init.signal.addEventListener('abort',()=>{timedOut=true;reject(init.signal.reason);},{once:true});});
        }
        return f.fetchImpl(url,init);
      }});
      assert.equal(timedOut,true,`${blockedPath} used the configured abort signal`);
      assert.equal(report.requestTimeoutMs,100);
      assert.equal(report.outcome,'failed');
      assert.equal(report.allocationOutcomeUnknown,true);
      assert.equal(report.cleanup.confirmed,false);
    }finally{clearTimeout(keepAlive);}
  }
});

function pairedFixture({ failSecond=false }={}) {
  let time=100_000,joined=false;
  const calls=[],terminalReads=new Set();
  const ids=['seat-left','seat-right'];
  const tokens=['a'.repeat(64),'b'.repeat(64)];
  function pairedRoom(index,terminal=false){
    const view=snapshot({tick:terminal?100:0,phase:terminal?'finished':'playing',result:terminal?{winnerTeam:7,reason:'score',tick:100}:null});
    view.self.playerId=ids[index];
    view.players=ids.map((id,i)=>({id,name:`AGENT Pair ${i}`,team:i+7,bot:false,participantKind:'agent'}));
    view.entities=[];
    return room(view,{playerId:ids[index],phase:terminal?'ended':joined?'playing':'waiting',terminalReason:terminal?'score':null});
  }
  return {calls,terminalReads,now:()=>time,sleep:async ms=>{time+=ms;await new Promise(resolvePromise=>setImmediate(resolvePromise));},
    fetchImpl:async(url,init)=>{
      const path=new URL(url).pathname;
      const body=init.body?JSON.parse(init.body):null;
      const index=init.headers.Cookie.includes(tokens[1])?1:0;
      calls.push({path,body,index,terminalCount:terminalReads.size});
      if(path==='/api/create')return json(pairedRoom(0),200,{'set-cookie':`rts_${CODE}=${tokens[0]}; HttpOnly; Path=/api`});
      if(path==='/api/join'){
        if(failSecond)return json({ok:false,error:'join_failed'},409);
        joined=true;
        return json(pairedRoom(1),200,{'set-cookie':`rts_${CODE}=${tokens[1]}; HttpOnly; Path=/api`});
      }
      if(path==='/api/state'){
        if(joined)terminalReads.add(index);
        return json(pairedRoom(index,joined));
      }
      if(path==='/api/leave')return json(pairedRoom(index,true));
      throw new Error('unexpected pair fixture command');
    },
  };
}

test('private pair waits for both results before leaving and whitelists deployment provenance',async()=>{
  const f=pairedFixture();
  const receipt={deploymentId:'d'.repeat(32),url:'http://localhost:8080',accountSecret:'private-receipt-field',modules:{
    'deploy/worker.mjs':{sha256:'1'.repeat(64)},'deploy/room.mjs':{sha256:'2'.repeat(64)},'shared/sim.mjs':{sha256:'3'.repeat(64)},
  }};
  const events=[];
  const report=await runAgentPair({...f,policyFactory:()=>()=>[],backendReceipt:receipt,deploymentId:receipt.deploymentId,onEvent:event=>events.push(event)});
  assert.equal(report.outcome,'passed',JSON.stringify(report));
  assert.equal(report.externalAgentSessionsConnected,2);
  assert.equal(report.independentHumanParticipants,0);
  assert.equal(report.sameFinalResult,true);
  assert.equal(report.bothObservedFinalResultBeforeLeave,true);
  assert.equal(report.cleanup.confirmed,true);
  assert.ok(f.calls.filter(call=>call.path==='/api/leave').every(call=>call.terminalCount===2));
  assert.equal(f.calls.find(call=>call.path==='/api/create').body.visibility,'private');
  assert.equal(f.calls.some(call=>call.path==='/api/search'),false);
  assert.equal(report.backendProvenance.apiAttested,false);
  assert.equal(report.backendProvenance.backendModuleSha256['deploy/room.mjs'],'2'.repeat(64));
  assert.match(report.clientSource.sha256,/^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(report).includes('private-receipt-field'),false);
  assert.equal(JSON.stringify(report).includes(CODE),false);
  assert.ok(events.every(event=>!('code' in event)));
  await assert.rejects(runAgentPair({...f,backendReceipt:receipt,deploymentId:'e'.repeat(32)}),error=>error.code==='deployment_receipt_mismatch');
});

test('failed private peer admission stops its partner and still releases the first seat',async()=>{
  const f=pairedFixture({failSecond:true});
  const report=await runAgentPair({...f,policyFactory:()=>()=>[]});
  assert.equal(report.outcome,'failed');
  assert.equal(report.bothObservedFinalResultBeforeLeave,false);
  assert.equal(report.externalAgentSessionsConnected,1);
  assert.equal(report.agents[0].cleanup.confirmed,true);
  assert.equal(report.agents[1].error,'join_failed');
  assert.equal(f.calls.filter(call=>call.path==='/api/leave').length,1);
});
