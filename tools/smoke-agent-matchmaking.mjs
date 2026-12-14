// SPDX-License-Identifier: Apache-2.0
// Consent/matchmaking smoke. Public synthetic human searches run only on loopback.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentHttpClient, AgentClientError, AGENT_LIMITS, normalizeBaseUrl } from './agent-player.mjs';

const MAX_REQUESTS = 40;
const CLEANUP_RESERVE = 6;
const CODE = /^[ABCD][ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}$/;
const isLoopback = (url) => ['localhost','127.0.0.1','[::1]','::1'].includes(new URL(url).hostname);

function delay(ms, signal) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) { reject(new AgentClientError('stopped')); return; }
    const stop=()=>{clearTimeout(timer);signal?.removeEventListener('abort',stop);reject(new AgentClientError('stopped'));};
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',stop);resolvePromise();},ms);
    signal?.addEventListener('abort',stop,{once:true});
  });
}

export async function runAgentMatchmakingSmoke({ baseUrl = process.env.RTS_BASE_URL || 'http://localhost:8080',
  fetchImpl = fetch, now = () => Date.now(), sleep = delay, signal,
  maxDurationMs = 150_000, requestTimeoutMs = AGENT_LIMITS.requestTimeoutMs, onEvent = () => {} } = {}) {
  const origin=normalizeBaseUrl(baseUrl);
  if (!Number.isSafeInteger(maxDurationMs)||maxDurationMs<1000||maxDurationMs>180_000) throw new AgentClientError('invalid_smoke_duration');
  if (!Number.isSafeInteger(requestTimeoutMs)||requestTimeoutMs<100||requestTimeoutMs>5000) throw new AgentClientError('invalid_request_timeout');
  const localPublicSearch=isLoopback(origin);
  const start=now();
  const report={
    schemaVersion:1,test:'agent-consent-and-matchmaking-smoke',outcome:'pending',
    coverage:localPublicSearch?'isolated_loopback_public_search':'remote_owned_private_rooms',
    independentHumanParticipants:0,builtInBots:0,
    automatedHumanDeclaredSeats:0,externalAgentSeatsAdmitted:0,rejectedAgentProbeRequests:0,
    requests:0,maxRequests:MAX_REQUESTS,maxDurationMs,requestTimeoutMs,assertions:[],
    cleanup:{attempted:false,confirmed:false},
  };
  const rawCookies=new Map();
  let humanCode=null,stage='create_off_room',humanAllocationUncertain=false;
  const consume=async(url,init)=>{
    const cleanup=new URL(url).pathname==='/api/leave';
    if(report.requests>=MAX_REQUESTS-(cleanup?0:CLEANUP_RESERVE))throw new AgentClientError('smoke_request_budget');
    if(!cleanup&&(signal?.aborted||now()-start>=maxDurationMs))throw new AgentClientError(signal?.aborted?'stopped':'duration_limit');
    report.requests++;
    return fetchImpl(url,init);
  };
  async function wait(ms){
    if(ms>maxDurationMs-(now()-start))throw new AgentClientError('duration_limit');
    let remaining=ms;
    while(remaining>0){const amount=Math.min(1000,remaining);await sleep(amount,signal);remaining-=amount;}
  }
  const clientOptions={baseUrl:origin,fetchImpl:consume,now,sleep,signal,maxRequests:30,maxDurationMs,requestTimeoutMs};
  const agent=new AgentHttpClient({...clientOptions,name:'Matchmaking QA'});
  const peer=new AgentHttpClient({...clientOptions,name:'Matchmaking QA two'});
  const check=(id,description,passed)=>{
    report.assertions.push({id,description,passed:Boolean(passed)});
    if(!passed){stage=id;throw new AgentClientError('assertion_failed');}
  };
  async function human(path,body,{cleanup=false}={}){
    for(let attempt=0;;attempt++){
      const timeout=AbortSignal.timeout(cleanup?2000:requestTimeoutMs);
      let response;
      try { response=await consume(origin+path,{
        method:body===undefined?'GET':'POST',redirect:'error',
        headers:{Origin:origin,Cookie:[...rawCookies].map(([key,value])=>`${key}=${value}`).join('; '),...(body===undefined?{}:{'Content-Type':'application/json'})},
        ...(body===undefined?{}:{body:JSON.stringify(body)}),
        signal:!cleanup&&signal?AbortSignal.any([timeout,signal]):timeout,
      }); } catch(error) {
        if(['/api/create','/api/search'].includes(path)&&!humanCode)humanAllocationUncertain=true;
        throw error;
      }
      const cookie=response.headers.get('set-cookie');
      if(cookie){
        const [key,value]=cookie.split(';')[0].split('=');
        if(/^rts_[ABCD][ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{7}$/.test(key)){
          if(value){rawCookies.set(key,value);humanCode=key.slice(4);}
          else rawCookies.delete(key);
        }
      }
      let data;
      try { data=await response.json(); }
      catch(error){if(['/api/create','/api/search'].includes(path)&&!humanCode&&(response.ok||response.status>=500))humanAllocationUncertain=true;throw error;}
      if(response.status>=500&&['/api/create','/api/search'].includes(path)&&!humanCode)humanAllocationUncertain=true;
      if(response.status===429&&!cleanup&&attempt<3){
        const seconds=Number(response.headers.get('retry-after'));
        const ms=Number.isFinite(seconds)&&seconds>0?seconds*1000:1000;
        onEvent({type:'admission_backoff',seconds:ms/1000});
        await wait(ms);continue;
      }
      return {status:response.status,data};
    }
  }
  async function leaveHuman(){
    if(!humanCode)return true;
    const owned=humanCode;
    for(let attempt=0;attempt<2;attempt++){
      try{
        const result=await human('/api/leave',{code:owned},{cleanup:true});
        if((result.status===200&&['ended','aborted'].includes(result.data.phase))||result.status===404){humanCode=null;rawCookies.clear();return true;}
        break;
      }catch{if(report.requests>=MAX_REQUESTS)break;}
    }
    return false;
  }
  try{
    // This synthetic human declaration is confined to a private room on remote hosts.
    const off=await human('/api/create',{name:'AutomatedQA human OFF',participantKind:'human',allowAgents:false,visibility:'private'});
    check('off_room','An owned private room freezes agent participation OFF.',off.status===200&&CODE.test(off.data.code||'')&&off.data.allowAgents===false&&off.data.visibility==='private');
    report.automatedHumanDeclaredSeats++;
    humanCode=off.data.code;
    stage='agent_off_rejection';
    let rejection;
    try{await agent.connect({mode:'join',code:humanCode});}catch(error){rejection=error;}
    check('agent_off_rejection','A declared external agent cannot join the OFF room.',rejection?.status===403&&rejection.code==='agent_not_allowed');
    report.rejectedAgentProbeRequests++;
    check('off_room_cleanup','The private OFF test room is released.',await leaveHuman());

    let positiveRoom;
    if(localPublicSearch){
      // Never execute this human-declared public search against a remote origin.
      stage='human_on_search';
      const waiting=await human('/api/search',{name:'AutomatedQA human ON',participantKind:'human',allowAgents:true});
      check('human_on_search','An isolated local human-declared ON search creates a public compatible room.',waiting.status===200&&waiting.data.phase==='waiting'&&waiting.data.allowAgents===true&&waiting.data.visibility==='public');
      report.automatedHumanDeclaredSeats++;
      humanCode=waiting.data.code;
      stage='agent_public_search';
      positiveRoom=await agent.connect({mode:'search'});
      check('agent_public_search','The declared agent searches into that same local ON room.',positiveRoom.code===humanCode&&positiveRoom.phase==='playing');
      report.externalAgentSeatsAdmitted++;
      stage='human_peer_observation';
      const observed=await human('/api/state?code='+humanCode);
      check('human_peer_observation','The other automated session sees the agent label.',observed.status===200&&observed.data.snapshot.players.some(player=>player.participantKind==='agent'&&player.bot===false));
    }else{
      stage='agent_private_create';
      const waiting=await agent.connect({mode:'create',visibility:'private'});
      check('agent_private_create','A declared agent creates an owned private ON room.',waiting.phase==='waiting'&&waiting.allowAgents===true&&waiting.visibility==='private');
      report.externalAgentSeatsAdmitted++;
      stage='agent_private_join';
      positiveRoom=await peer.connect({mode:'join',code:waiting.code});
      check('agent_private_join','A second declared agent joins only the known private code.',positiveRoom.phase==='playing'&&positiveRoom.code===waiting.code);
      report.externalAgentSeatsAdmitted++;
      await agent.readState();
    }
    const view=positiveRoom.snapshot;
    check('participant_labels','External agent seats have explicit agent labels and are not built-in bots.',view.players.filter(player=>player.participantKind==='agent').length===(localPublicSearch?1:2)&&view.players.every(player=>player.bot===false));
    stage='agent_resume';
    const oldPlayer=agent.playerId;
    const resumed=await agent.reconnect();
    check('agent_resume','Agent reconnect preserves its seat and declared kind.',resumed.playerId===oldPlayer&&resumed.participantKind==='agent'&&resumed.allowAgents===true);
    report.outcome='passed';
  }catch(error){
    report.outcome=error instanceof AgentClientError&&['duration_limit','smoke_request_budget'].includes(error.code)?'bounded_stop':'failed';
    report.failure={stage,code:error instanceof AgentClientError?error.code:'request_or_response_error'};
  }finally{
    report.cleanup.attempted=true;
    const humanClean=await leaveHuman();
    const agentClean=await agent.leave();
    const peerClean=await peer.leave();
    report.allocationOutcomeUnknown=humanAllocationUncertain||agent.stats().allocationOutcomeUnknown||peer.stats().allocationOutcomeUnknown;
    report.cleanup.confirmed=!report.allocationOutcomeUnknown&&humanClean&&(!agentClean.attempted||agentClean.confirmed)&&(!peerClean.attempted||peerClean.confirmed);
    if(!report.cleanup.confirmed)report.outcome='failed';
    report.assertionsPassed=report.assertions.filter(assertion=>assertion.passed).length;
    report.elapsedMs=Math.max(0,now()-start);
  }
  return report;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  const stop=new AbortController();
  process.once('SIGINT',()=>stop.abort());process.once('SIGTERM',()=>stop.abort());
  try{
    const report=await runAgentMatchmakingSmoke({signal:stop.signal,onEvent:event=>process.stderr.write(JSON.stringify(event)+'\n')});
    process.stdout.write(JSON.stringify(report,null,2)+'\n');
    process.exitCode=report.outcome==='passed'?0:1;
  }catch(error){process.stderr.write(JSON.stringify({error:error instanceof AgentClientError?error.code:'matchmaking_smoke_failed'})+'\n');process.exitCode=1;}
}
