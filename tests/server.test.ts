import {describe,test,expect,beforeAll,afterAll} from "bun:test";
import {randomUUID,randomBytes} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {event} from "./fixtures.js";
import {claimKey} from "../apps/server/src/vault-model.js";

const enabled=!!process.env.TEST_DATABASE_URL;
if(enabled){process.env.DATABASE_URL=process.env.TEST_DATABASE_URL;process.env.ENCRYPTION_KEY=randomBytes(32).toString("hex");process.env.PUBLIC_URL="http://localhost:7692";}
describe.skipIf(!enabled)("PostgreSQL end-to-end API and MCP",()=>{
  let app:any,pool:any,tenant:any,userA:string,userB:string,userC:string,keyA:string,keyB:string,keyC:string,cookie:string,vaultRoot:string,sessionId="ses_"+randomUUID();
  const password="integration-only-password-long";
  const origin={origin:"http://localhost:7692"};
  const bearer=(key:string)=>({authorization:`Bearer ${key}`});
  beforeAll(async()=>{
    const db=await import("../apps/server/src/db.js");pool=db.pool;tenant=db.tenant;await db.migrate();
    vaultRoot=await mkdtemp("/tmp/opencode/vault-api-test-");process.env.VAULT_ROOT=vaultRoot;
    const security=await import("../apps/server/src/security.js");
    const suffix=randomUUID();userA=await security.createUser(`a-${suffix}@example.test`,password,true);userB=await security.createUser(`b-${suffix}@example.test`,password);userC=await security.createUser(`c-${suffix}@example.test`,password);
    app=await (await import("../apps/server/src/app.js")).buildApp(false);
    const login=await app.inject({method:"POST",url:"/api/auth/login",headers:origin,payload:{email:`a-${suffix}@example.test`,password}});expect(login.statusCode).toBe(200);cookie=String(Array.isArray(login.headers["set-cookie"])?login.headers["set-cookie"][0]:login.headers["set-cookie"]).split(";")[0];
    const result=await app.inject({method:"POST",url:"/api/keys",headers:{...origin,cookie},payload:{name:"client",scopes:["ingest","read"]}});expect(result.statusCode).toBe(200);keyA=result.json().key;
    keyB=`obs_${security.token()}`;await pool.query("INSERT INTO api_keys VALUES($1,$2,$3,$4,$5,$6,now(),NULL,NULL)",[randomUUID(),userB,"client-b",security.hash(keyB),security.encrypt(keyB),["ingest","read"]]);
    keyC=`obs_${security.token()}`;await pool.query("INSERT INTO api_keys VALUES($1,$2,$3,$4,$5,$6,now(),NULL,NULL)",[randomUUID(),userC,"client-c",security.hash(keyC),security.encrypt(keyC),["ingest","read"]]);
  });
  afterAll(async()=>{
    await app?.close();if(pool){await pool.query("DELETE FROM invitations WHERE created_by=ANY($1::uuid[])",[[userA,userB,userC].filter(Boolean)]);await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])",[[userA,userB,userC].filter(Boolean)]);await pool.end();}
    if(vaultRoot)await rm(vaultRoot,{recursive:true,force:true});
  });
  test("anonymous users cannot read usage or ingest; browser CSRF and key-management boundaries hold",async()=>{
    expect((await app.inject("/api/analytics")).statusCode).toBe(401);
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:origin,payload:{events:[event()]}})).statusCode).toBe(401);
    expect((await app.inject({method:"POST",url:"/api/keys",headers:{cookie,origin:"https://evil.test"},payload:{name:"bad",scopes:["read"]}})).statusCode).toBe(403);
    expect((await app.inject({method:"POST",url:"/api/keys",headers:bearer(keyA),payload:{name:"bad",scopes:["read"]}})).statusCode).toBe(403);
  });
  test("transcript parts and summaries are stored once, revised only by newer sources, and tenant-isolated",async()=>{
    const installationId=randomUUID(),sessionId=`ses_${randomUUID()}`,textHash=`sha256:${"a".repeat(64)}`,mediaHash=`sha256:${"b".repeat(64)}`;
    const part={installationId,sessionId,messageId:"msg_memory",partId:"part_memory",kind:"prompt",role:"user",text:"scrubbed transcript text",contentHash:textHash,truncated:false,originalBytes:23,observedAt:1700000000000,media:{contentHash:mediaHash,mime:"image/png",bytes:42,availability:"inline"}};
    const post=()=>app.inject({method:"POST",url:"/api/content",headers:bearer(keyA),payload:{parts:[part]}});
    const first=await post();expect(first.statusCode).toBe(200);expect(first.json().mediaPending).toEqual([mediaHash]);
    expect((await post()).json().mediaPending).toEqual([mediaHash]);
    const summary={installationId,sessionId,targetKind:"session",targetId:sessionId,summaryShort:"first",summaryDetailed:"details",keyDecisions:[],filesTouched:[],concepts:[],generatorModel:"test/model",promptVersion:"v1",sourceHash:textHash};
    expect((await app.inject({method:"POST",url:"/api/summaries",headers:bearer(keyA),payload:summary})).statusCode).toBe(200);
    expect((await app.inject({method:"POST",url:"/api/summaries",headers:bearer(keyA),payload:{...summary,promptVersion:"v2",summaryShort:"second"}})).statusCode).toBe(200);
    const stored=await tenant(userA,async(db:any)=>({
      content:(await db.query("SELECT content_text,truncated FROM session_contents WHERE session_id=$1",[sessionId])).rows,
      media:(await db.query("SELECT mime,bytes,availability FROM media_assets WHERE content_hash=$1",[mediaHash])).rows,
      summaries:(await db.query("SELECT summary_short,prompt_version FROM summaries WHERE session_id=$1",[sessionId])).rows,
    }));
    expect(stored.content).toEqual([{content_text:"scrubbed transcript text",truncated:false}]);
    expect(stored.media).toEqual([{mime:"image/png",bytes:"42",availability:"inline"}]);
    expect(stored.summaries).toEqual([{summary_short:"second",prompt_version:"v2"}]);
    for(const table of ["session_contents","summaries"]){
      expect(await tenant(userB,async(db:any)=>(await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE session_id=$1`,[sessionId])).rows[0].n)).toBe(0);
    }
    expect(await tenant(userB,async(db:any)=>(await db.query("SELECT count(*)::int AS n FROM media_assets WHERE content_hash=$1",[mediaHash])).rows[0].n)).toBe(0);
    const sessionEvent=event({installationId,sessionId,kind:"session",entityId:sessionId,messageId:null,data:{title:"Memory coverage test",status:"completed",startedAt:1700000000000,endedAt:1700000001000}});
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[sessionEvent]}})).statusCode).toBe(200);
    const coverage=(await app.inject({url:"/api/memory/coverage",headers:bearer(keyA)})).json();
    expect(coverage.sessions.withContent).toBeGreaterThanOrEqual(1);
    expect(coverage.sessions.withSummary).toBeGreaterThanOrEqual(1);
    expect(coverage.content.parts).toBeGreaterThanOrEqual(1);
    expect(coverage.summaries.total).toBeGreaterThanOrEqual(1);
    expect(coverage.media.assets).toBeGreaterThanOrEqual(1);
    const memory=(await app.inject({url:`/api/memory/session?sessionId=${encodeURIComponent(sessionId)}&installationId=${installationId}`,headers:bearer(keyA)})).json();
    expect(memory.summaries.some((item:any)=>item.target_kind==="session"&&item.summary_short==="second")).toBe(true);
    expect(memory.content.some((item:any)=>item.kind==="prompt"&&item.parts===1)).toBe(true);
    expect(memory.media.parts).toBe(0);
    const listed=(await app.inject({url:`/api/entities/session?sessionId=${sessionId}`,headers:bearer(keyA)})).json().items.find((item:any)=>item.session_id===sessionId);
    expect(listed.data.summaryShort).toBe("second");
    expect(listed.data.contentParts).toBe(1);
    expect(Number(listed.data.contentBytes)).toBeGreaterThan(0);
    expect((await app.inject({url:"/api/memory/coverage",headers:bearer(keyB)})).json().content.parts).toBe(0);
  });
  test("vault claims fold out of order, commit with provenance, and remain tenant-isolated",async()=>{
    const concept=`test/vault-${randomUUID()}`,installationId=randomUUID();
    const ref=(sessionId:string,observedAt:number)=>({installationId,sessionId,messageId:`${sessionId}:msg`,observedAt});
    const base={concept,subject:"test.value",modality:"fact",scope:"global",scopeValue:null,evidenceTier:"tool_verified",singleValued:true};
    const post=(payload:any)=>app.inject({method:"POST",url:"/api/vault/claims",headers:bearer(keyA),payload});
    const october={...base,statement:"The value is 2.",polarity:"affirm",evidence:[ref("ses_oct",2000)]};
    const march={...base,statement:"The value is 1.",polarity:"affirm",evidence:[ref("ses_mar",1000)]};
    expect((await post({claims:[october],source:{installationId,machine:"test-machine",rootSessionId:"ses_oct",model:"test/model",promptVersion:"v1"}})).statusCode).toBe(200);
    expect((await post({claims:[march],source:{installationId,machine:"test-machine",rootSessionId:"ses_mar",model:"test/model",promptVersion:"v1"}})).statusCode).toBe(200);
    const query=encodeURIComponent(concept);
    const claims=(await app.inject({url:`/api/vault/claims?concept=${query}`,headers:bearer(keyA)})).json();
    expect(claims.total).toBe(2);
    expect(claims.items.find((item:any)=>item.statement==="The value is 1.").status).toBe("superseded");
    expect(claims.items.find((item:any)=>item.statement==="The value is 2.").status).toBe("active");
    const concepts=(await app.inject({url:"/api/vault/concepts",headers:bearer(keyA)})).json();
    expect(concepts.some((item:any)=>item.concept===concept)).toBe(true);
    const note=(await app.inject({url:`/api/vault/note?concept=${query}`,headers:bearer(keyA)})).json();
    expect(note.markdown).toContain("## History");
    expect(note.markdown).toContain("The value is 2.");
    const log=(await app.inject({url:`/api/vault/log?concept=${query}`,headers:bearer(keyA)})).json();
    expect(log[0].trailers["X-Observatory-Machine"]).toBe("test-machine");
    expect(log[0].trailers["X-Observatory-Root-Session"]).toBe("ses_mar");
    expect((await app.inject({url:`/api/vault/claims?concept=${query}`,headers:bearer(keyB)})).json().total).toBe(0);
    expect((await app.inject({url:`/api/vault/note?concept=${query}`,headers:bearer(keyB)})).statusCode).toBe(404);
    const mcp=await app.inject({method:"POST",url:"/mcp",headers:{...bearer(keyA),...origin,"content-type":"application/json",accept:"application/json, text/event-stream"},payload:{jsonrpc:"2.0",id:3,method:"tools/call",params:{name:"search_vault",arguments:{query:"value",concept}}}});
    expect(mcp.statusCode).toBe(200);
    expect(JSON.parse(mcp.json().result.content[0].text).claims.some((item:any)=>item.concept===concept)).toBe(true);
  });
  test("late cross-concept contradictions reload their target concept",async()=>{
    const installationId=randomUUID(),conceptA=`test/vault-source-${randomUUID()}`,conceptB=`test/vault-target-${randomUUID()}`;
    const ref=(sessionId:string,observedAt:number)=>({installationId,sessionId,messageId:`${sessionId}:msg`,observedAt});
    const target={concept:conceptB,subject:"test.target",statement:"The target is true.",polarity:"affirm",modality:"fact",scope:"global",scopeValue:null,evidenceTier:"tool_verified",singleValued:true,evidence:[ref("ses_target",1000)]};
    const targetKey=claimKey({concept:conceptB,scope:"global",subject:"test.target",polarity:"affirm",statement:"The target is true."});
    const source={concept:conceptA,subject:"test.source",statement:"The target is false.",polarity:"deny",modality:"fact",scope:"global",scopeValue:null,evidenceTier:"tool_verified",singleValued:true,evidence:[ref("ses_source",1000)],contradicts:[targetKey]};
    const post=(claims:any[])=>app.inject({method:"POST",url:"/api/vault/claims",headers:bearer(keyA),payload:{claims}});
    expect((await post([target])).statusCode).toBe(200);
    expect((await post([source])).statusCode).toBe(200);
    const targetClaims=(await app.inject({url:`/api/vault/claims?concept=${encodeURIComponent(conceptB)}`,headers:bearer(keyA)})).json();
    expect(targetClaims.items[0].status).toBe("disputed");
    const conflicts=(await app.inject({url:"/api/vault/conflicts",headers:bearer(keyA)})).json();
    expect(conflicts.items.some((item:any)=>item.class==="explicit"&&[item.claim_a,item.claim_b].includes(targetKey))).toBe(true);
    const targetNote=(await app.inject({url:`/api/vault/note?concept=${encodeURIComponent(conceptB)}`,headers:bearer(keyA)})).json();
    expect(targetNote.markdown).toContain("## Disputed");
  });
  test("acknowledged duplicates and message/step snapshots do not double-count usage",async()=>{
    const step=event({sessionId,entityId:"part_canonical",messageId:"msg_canonical"});
    const message=event({sessionId,kind:"message",entityId:"msg_canonical",messageId:"msg_canonical",data:{...step.data,cost:0.001}});
    const attempt=event({sessionId,kind:"attempt",entityId:"attempt_context",messageId:"msg_canonical",data:{...step.data,contextLimit:200,usageSource:"provider",usageSemantics:"opencode-exclusive-input",status:"completed",durationMs:80}});
    const body={events:[message,step,attempt]};
    for(let i=0;i<2;i++){const result=await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:body});expect(result.statusCode).toBe(200);expect(result.json().acknowledged).toEqual([message.eventId,step.eventId,attempt.eventId]);}
    const result=await app.inject({url:`/api/analytics?sessionId=${sessionId}`,headers:bearer(keyA)});expect(result.statusCode).toBe(200);
    expect(result.json().summary.calls).toBe(1);expect(Number(result.json().summary.input_tokens)).toBe(100);expect(Number(result.json().summary.output_tokens)).toBe(20);
    expect(result.json().outputDistribution.reduce((sum:number,b:any)=>sum+b.calls,0)).toBe(1);expect(result.json().contextDistribution[0].range).toBe("50–75%");expect(Number(result.json().contextPercentiles.p50_ratio)).toBeCloseTo(.7);
    const newer=event({sessionId,entityId:step.entityId,messageId:step.messageId,revision:step.revision+10,data:{...step.data,inputTokens:120}});
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[newer]}});
    const stale=event({...step,eventId:randomUUID()});await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[stale]}});
    expect(Number((await app.inject({url:`/api/analytics?sessionId=${sessionId}`,headers:bearer(keyA)})).json().summary.input_tokens)).toBe(120);
    const historical=event({sessionId,kind:"step",entityId:step.entityId,messageId:step.messageId,revision:step.revision+1000,historical:true,data:{...step.data,inputTokens:999,outputTokens:888}});
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[historical]}});
    const protectedData=await app.inject({url:`/api/entities/step?sessionId=${sessionId}`,headers:bearer(keyA)});
    expect(protectedData.json().items[0].historical).toBe(false);expect(protectedData.json().items[0].data.inputTokens).toBe(120);
    expect((await app.inject({url:`/api/analytics?sessionId=${sessionId}`,headers:bearer(keyA)})).json().summary.imported_calls).toBe(0);
    const laterLive=event({sessionId,entityId:step.entityId,messageId:step.messageId,revision:step.revision+20,data:{...step.data,inputTokens:130}});
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[laterLive]}});
    expect(Number((await app.inject({url:`/api/analytics?sessionId=${sessionId}`,headers:bearer(keyA)})).json().summary.input_tokens)).toBe(130);
  });
  test("V2 recovery and live steps count each completed message once, excluding orphan running starts",async()=>{
    const id=`ses_${randomUUID()}`,messageID=`msg_${randomUUID()}`,base=event().data;
    const historical=event({sessionId:id,kind:"message",entityId:messageID,messageId:messageID,historical:true,data:base});
    const orphan=event({sessionId:id,entityId:`${messageID}:step:old-start`,messageId:messageID,data:{status:"running",startedAt:100}});
    const step=event({sessionId:id,entityId:`${messageID}:step`,messageId:messageID,data:base});
    const post=async(events:any[])=>expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events}})).statusCode).toBe(200);
    const summary=async()=>(await app.inject({url:`/api/analytics?sessionId=${id}`,headers:bearer(keyA)})).json().summary;
    await post([historical]);expect((await summary()).calls).toBe(1);
    await post([orphan]);expect((await summary()).calls).toBe(1);
    await post([step]);expect((await summary()).calls).toBe(1);expect((await summary()).input_tokens).toBe(100);
    await post([event({...historical,eventId:randomUUID()})]);expect((await summary()).calls).toBe(1);
  });
  test("auxiliary usage is deduplicated only by matching parent, installation, provider and model",async()=>{
    const sessionId=`ses_${randomUUID()}`,parent=`user_${randomUUID()}`,messageId=`msg_${randomUUID()}`;
    const usage=event().data;
    const message=event({sessionId,kind:"message",entityId:messageId,messageId,data:{...usage,parentMessageId:parent}});
    const attempts=[
      {},
      {provider:"other"},
      {model:"other"},
    ].map(data=>event({sessionId,kind:"attempt",messageId:parent,data:{...usage,purpose:"auxiliary",...data}}));
    const otherInstallation=event({sessionId,kind:"attempt",installationId:randomUUID(),messageId:parent,data:{...usage,purpose:"auxiliary"}});
    const result=await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[message,...attempts,otherInstallation]}});
    expect(result.statusCode).toBe(200);
    const stats=await app.inject({url:`/api/analytics?sessionId=${sessionId}`,headers:bearer(keyA)});
    expect(stats.statusCode).toBe(200);expect(stats.json().summary.calls).toBe(4);
    // Updating the parent must update the indexed lookup too, restoring the unmatched attempt.
    const updated=event({...message,eventId:randomUUID(),revision:message.revision+1,data:{...message.data,parentMessageId:"different-parent"}});
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[updated]}})).statusCode).toBe(200);
    expect((await app.inject({url:`/api/analytics?sessionId=${sessionId}`,headers:bearer(keyA)})).json().summary.calls).toBe(5);
  });
  test("analytics component profiling preserves results and identifies cache-miss work",async()=>{
    const {analytics}=await import("../apps/server/src/analytics.js");
    const {invalidateAnalytics}=await import("../apps/server/src/cache.js");
    const sessionId=`ses_${randomUUID()}`,step=event({sessionId});
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[step]}})).statusCode).toBe(200);
    const query={sessionId,from:step.observedAt,to:step.observedAt+1000,groupBy:"provider"};
    const expected=await analytics(userA,query);
    invalidateAnalytics(userA);
    const samples:import("../apps/server/src/analytics.js").AnalyticsProfile[]=[];
    const actual=await analytics(userA,query,sample=>samples.push(sample));
    expect(actual).toEqual(expected);
    expect(samples.find(sample=>sample.component==="hourly buckets + exact boundaries")).toMatchObject({inputRecords:1,outputRecords:1});
    expect(samples.find(sample=>sample.component==="bucket totals + breakdowns + charts")).toMatchObject({inputRecords:1,outputRecords:1});
    expect(samples.every(sample=>sample.ms>=0)).toBe(true);
    expect(samples.every(sample=>sample.startedAt>=0&&sample.cpuMs>=0&&Number.isFinite(sample.heapDeltaBytes))).toBe(true);
    expect(samples.some(sample=>sample.component==="usage SQL + driver")).toBe(false);
    const cachedSamples:unknown[]=[];
    expect(await analytics(userA,query,sample=>cachedSamples.push(sample))).toEqual(expected);
    expect(cachedSamples).toHaveLength(0);
  });
  test("tenant-scoped APIs and PostgreSQL RLS prevent reads across users",async()=>{
    const result=await app.inject({url:`/api/analytics?sessionId=${sessionId}`,headers:bearer(keyB)});expect(result.json().summary.calls).toBe(0);
    expect((await app.inject({url:`/api/entities/step?sessionId=${sessionId}`,headers:bearer(keyB)})).json().total).toBe(0);
    const role=await pool.query("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user");expect(role.rows[0].rolsuper).toBe(false);expect(role.rows[0].rolbypassrls).toBe(false);
    const hidden=await tenant(userB,async(db:any)=>(await db.query("SELECT count(*)::int AS n FROM entities WHERE session_id=$1",[sessionId])).rows[0].n);expect(hidden).toBe(0);
    for(const table of ["usage_facts","usage_hourly","usage_dirty","usage_rollup_state","session_contents","media_assets","summaries","vault_concepts","vault_claims","vault_edges","vault_conflicts","vault_jobs","librarian_decisions"]){
      expect(await tenant(userB,async(db:any)=>(await db.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id=$1`,[userA])).rows[0].n)).toBe(0);
    }
  });
  test("hourly analytics matches raw analytics across exact boundaries, filters, corrections and rebuilds",async()=>{
    const {analytics,analyticsLegacy}=await import("../apps/server/src/analytics.js");
    const {invalidateAnalytics}=await import("../apps/server/src/cache.js");
    const {refreshUsage}=await import("../apps/server/src/rollups.js");
    const sessionId=`ses_${randomUUID()}`,h=3600000,base=Math.floor(1700000000000/h)*h;
    const steps=Array.from({length:10},(_,i)=>event({sessionId,observedAt:base+i*1300000+500,revision:base+i*1300000+1000,data:{...event().data,inputTokens:100+i,durationMs:10+i,agent:i%2?"plan":"build",...(i===9?{inputTokens:null,cost:null}:{}),...(i===8?{account:"test-account",authType:"oauth"}:{})}}));
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:steps}})).statusCode).toBe(200);
    const equal=(a:any,b:any)=>{
      if(typeof a==="number"&&typeof b==="number")expect(a).toBeCloseTo(b,8);
      else if(a!==null&&b!==null&&typeof a==="object"&&typeof b==="object"){
        expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());for(const key of Object.keys(b))equal(a[key],b[key]);
      }else expect(a).toEqual(b);
    };
    const verify=async()=>{
      for(const range of [{from:base,to:base+4*h},{from:base+123,to:base+h+456},{from:base+h+500,to:base+h+1500},{from:base-100*24*h,to:base+100*24*h},{to:base+4*h}]){
        for(const filter of [{},{model:"test-model"},{account:"test-account"},{status:"completed"},{projectId:"prj_test"},{sessionId}]){
          const q={...range,...filter,installationId:steps[0]!.installationId,groupBy:"provider"};
          // Scope the unfiltered query to this fixture's unique machine.
          const query={...q,machine:"rollup-fixture"};equal(await analytics(userA,query),await analyticsLegacy(userA,query));
        }
      }
    };
    const upload=async(events:any[])=>{expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:events.map(e=>({...e,machine:"rollup-fixture"}))}})).statusCode).toBe(200);};
    await upload(steps.map(e=>({...e,eventId:randomUUID(),revision:e.revision+1})));await verify();
    const changed=steps[0]!;
    await upload([event({...changed,eventId:randomUUID(),revision:changed.revision+100,data:{...changed.data,model:"changed",inputTokens:900}})]);await verify();
    await tenant(userA,async(db:any)=>{await db.query("DELETE FROM entities WHERE user_id=$1 AND installation_id=$2 AND kind='step' AND entity_id=$3",[userA,steps[1]!.installationId,steps[1]!.entityId]);});
    invalidateAnalytics(userA);await verify();
    await tenant(userA,async(db:any)=>{await db.query("UPDATE usage_hourly SET metrics[1]=metrics[1]+7 WHERE user_id=$1",[userA]);await refreshUsage(db,userA,true);});invalidateAnalytics(userA);await verify();
  },30000);
  test("fact triggers move contributions and roll back hourly changes atomically",async()=>{
    const marker=new Error("rollback trigger test");
    await expect(tenant(userA,async(db:any)=>{
      const baseline=Number((await db.query("SELECT sum(metrics[1]) AS calls FROM usage_hourly WHERE user_id=$1",[userA])).rows[0].calls);
      const row=(await db.query("SELECT installation_id,kind,entity_id FROM usage_facts WHERE user_id=$1 LIMIT 1",[userA])).rows[0];
      const args=[userA,row.installation_id,row.kind,row.entity_id];
      await db.query(`UPDATE usage_facts SET observed_at=observed_at+3600000,dimensions=jsonb_set(dimensions,'{machine}','"moved-by-trigger"') WHERE user_id=$1 AND installation_id=$2 AND kind=$3 AND entity_id=$4`,args);
      expect(Number((await db.query("SELECT sum(metrics[1]) AS calls FROM usage_hourly WHERE user_id=$1 AND dimensions->>'machine'='moved-by-trigger'",[userA])).rows[0].calls)).toBe(1);
      await db.query("DELETE FROM usage_facts WHERE user_id=$1 AND installation_id=$2 AND kind=$3 AND entity_id=$4",args);
      expect(Number((await db.query("SELECT sum(metrics[1]) AS calls FROM usage_hourly WHERE user_id=$1",[userA])).rows[0].calls)).toBe(baseline-1);
      throw marker;
    })).rejects.toBe(marker);
  });
  test("deleting steps and messages restores the correct canonical fallback in full-hour buckets",async()=>{
    const {analytics}=await import("../apps/server/src/analytics.js"),{invalidateAnalytics}=await import("../apps/server/src/cache.js");
    const sessionId=`ses_${randomUUID()}`,messageId=`msg_${randomUUID()}`,parent=`user_${randomUUID()}`,base=Math.floor(1700000000000/3600000)*3600000;
    const data=event().data,message=event({sessionId,kind:"message",entityId:messageId,messageId,data:{...data,parentMessageId:parent}});
    const auxiliary=event({sessionId,kind:"attempt",messageId:parent,data:{...data,purpose:"auxiliary",inputTokens:80}});
    const step=event({sessionId,messageId,data:{...data,inputTokens:120}});
    const query={machine:`fallback-${sessionId}`,from:base,to:base+3600000};
    const summary=async()=>{invalidateAnalytics(userA);return(await analytics(userA,query)).summary;};
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[message,auxiliary,step].map(e=>({...e,machine:query.machine}))}})).statusCode).toBe(200);
    expect((await summary()).input_tokens).toBe(120);
    const remove=async(kind:string,id:string)=>tenant(userA,(db:any)=>db.query("DELETE FROM entities WHERE user_id=$1 AND installation_id=$2 AND kind=$3 AND entity_id=$4",[userA,step.installationId,kind,id]));
    await remove("step",step.entityId);expect((await summary()).input_tokens).toBe(100);
    await remove("message",message.entityId);expect((await summary()).input_tokens).toBe(80);
    await remove("attempt",auxiliary.entityId);expect((await summary()).calls).toBe(0);
  });
  test("market catalog changes invalidate persisted usage valuation",async()=>{
    const {analytics}=await import("../apps/server/src/analytics.js"),{invalidateAnalytics}=await import("../apps/server/src/cache.js");
    const sessionId=`ses_${randomUUID()}`,model=`catalog-${randomUUID()}`,step=event({sessionId,data:{...event().data,model}});
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[step]}})).statusCode).toBe(200);
    const cost=async()=>{invalidateAnalytics(userA);return(await analytics(userA,{sessionId})).summary.market_cost;};
    expect(await cost()).toBeNull();
    try{
      await pool.query("INSERT INTO market_rates VALUES($1,1,2,0.5,0)",[model]);expect(await cost()).toBeCloseTo(.000168,10);
      await pool.query("UPDATE market_rates SET input=2 WHERE model_pattern=$1",[model]);expect(await cost()).toBeCloseTo(.000268,10);
    }finally{await pool.query("DELETE FROM market_rates WHERE model_pattern=$1",[model]);}
    expect(await cost()).toBeNull();
  });
  test("warranted full rebuilds defer to the background worker and reads stay consistent",async()=>{
    const {analytics}=await import("../apps/server/src/analytics.js"),{invalidateAnalytics}=await import("../apps/server/src/cache.js");
    const {refreshUsage,rebuildUsage,usageState}=await import("../apps/server/src/rollups.js");
    const sessionId=`ses_${randomUUID()}`,model=`defer-${randomUUID()}`;
    const step=(n:number)=>event({sessionId,entityId:`defer-step-${n}`,observedAt:1700000000000+n,revision:1700000001000+n,
      data:{...event().data,model,reasoningTokens:0,cacheReadTokens:0,inputTokens:1_000_000,outputTokens:100_000}});
    const ingestStep=async(n:number)=>expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[step(n)]}})).statusCode).toBe(200);
    await ingestStep(1);
    const cost=async()=>{invalidateAnalytics(userA);return(await analytics(userA,{sessionId})).summary.market_cost;};
    expect(await cost()).toBeNull();
    try{
      // A catalog change warrants a full rebuild; ingest must acknowledge the
      // next event without carrying it, and reads must join the background
      // rebuild before serving the new generation.
      await pool.query("INSERT INTO market_rates VALUES($1,1,2,0.5,0)",[model]);
      await ingestStep(2);
      expect(await cost()).toBeCloseTo(2.4,10);
      const settled=await tenant(userA,async(db:any)=>usageState(db,userA));
      expect(settled.ready).toBe(true);expect(settled.current).toBe(true);expect(settled.dirty).toBe(false);
      // deferFull leaves a warranted rebuild pending instead of running it.
      await pool.query("UPDATE usage_catalog_version SET revision=revision+1");
      await tenant(userA,async(db:any)=>{
        expect((await refreshUsage(db,userA,false,true))?.deferred).toBe(true);
        const state=await usageState(db,userA);
        expect(state.current).toBe(false);expect(state.dirty).toBe(false);
      });
      // The background worker completes the pending rebuild and reads observe it.
      await rebuildUsage(userA);
      const done=await tenant(userA,async(db:any)=>usageState(db,userA));
      expect(done.ready).toBe(true);expect(done.current).toBe(true);
      expect(await cost()).toBeCloseTo(2.4,10);
    }finally{
      await pool.query("DELETE FROM market_rates WHERE model_pattern=$1",[model]);
      await rebuildUsage(userA);invalidateAnalytics(userA);
    }
  });
  test("recent and locally served model identifiers receive reference pricing",async()=>{
    const {analytics}=await import("../apps/server/src/analytics.js"),{invalidateAnalytics}=await import("../apps/server/src/cache.js");
    for(const [model,expected] of [["deepseek-v4-1-flash-1017",.21],["deepseek/deepseek-v4.1-flash-1017",.21],["DeepSeek-V4.1-Flash-1017",.21],["zai-glm-5-3-flash",.20],["zai-glm-5-3",1.84],["mistral-large-4",.91],["qwen-3.8-27b",.3375],["Swift-1.5-Qwen3.8-27B",.3375],["Kimi-K3-1M",4.5],["DeepSeek-V4.1-Flash-HZDR",.21],["deepseek-v4-flash-0731",.0734],["antigravity-gemini-3.8-flash-tiered",1.125],["GPT-OSS-120B",.21],["Qwen3.8-Flash-Next-NVFP4",.197],["gpt-6.3-astra",12],["gpt-6.2-sol-fast",6],["gpt-5.6",8],["glm-5.4",1.84],["zai-glm-5-4",1.84],["laguna-s-2.1-free",.108],["zai-glm-5-3-flash-vibe-free",.20],["x-preview-f-free",.20],["mistral-small-4-119b",.21],["gemini-helium",2.25],["google/gemini-helium",2.25],["gemini-4-carbon",6],["Mistral-5-0-Flash",.27],["mistralai/mistral-5-nano",.135],["DeepSeek-V4.1-Flash-1214",.21],["deepseek-v4-1-flash-1214",.21],["deepseek-v4.1-flash-fast",.42],["gpt-6.3-astra-fast",24],["minimax-m4",1.11],["muse-ember-1.1-free",.105],["muse-glimmer-1.5",.42],["amazon-ergo-1.0",1.43],["glm-5.3-fast",3.68],["zai-glm-5-3-fast",3.68],["kimi-k3.1-pro-fast",6]] as const){
      const sessionId=`ses_${randomUUID()}`,step=event({sessionId,data:{...event().data,model,inputTokens:1_000_000,outputTokens:100_000,reasoningTokens:0,cacheReadTokens:0,cacheWriteTokens:0}});
      expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[step]}})).statusCode).toBe(200);
      invalidateAnalytics(userA);
      const summary=(await analytics(userA,{sessionId})).summary;
      expect(summary.market_cost).toBeCloseTo(expected,8);expect(summary.unknown_market_calls).toBe(0);
    }
  });
  test("current Kimi K3.1 Pro usage receives catalog market pricing",async()=>{
    const {analytics}=await import("../apps/server/src/analytics.js"),{invalidateAnalytics}=await import("../apps/server/src/cache.js");
    const rates=(await pool.query("SELECT model_pattern,input::float8 AS input,output::float8 AS output,cache_read::float8 AS cache_read,cache_write::float8 AS cache_write FROM market_rates WHERE model_pattern IN ('kimi-k3.1-pro','kimi-k3.1-pro-highspeed') ORDER BY model_pattern")).rows;
    expect(rates).toEqual([
      {model_pattern:"kimi-k3.1-pro",input:2,output:10,cache_read:.2,cache_write:2},
      {model_pattern:"kimi-k3.1-pro-highspeed",input:4,output:20,cache_read:.2,cache_write:4},
    ]);
    const sessionId=`ses_${randomUUID()}`,step=event({sessionId,data:{...event().data,provider:"opencode-go",model:"kimi-k3.1-pro",inputTokens:1_000_000,outputTokens:100_000,reasoningTokens:0,cacheReadTokens:200_000,cacheWriteTokens:100_000,cost:0,costSource:"opencode-estimate"}});
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[step]}})).statusCode).toBe(200);
    invalidateAnalytics(userA);
    const summary=(await analytics(userA,{sessionId})).summary;
    expect(summary.market_cost).toBeCloseTo(3.24,8);
    expect(summary.unknown_market_calls).toBe(0);
  });
  test("rollup dimension keys preserve escaped and Unicode metadata",async()=>{
    const machine='quoted " \\ newline\n café',sessionId=`ses_${randomUUID()}`;
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[event({machine,sessionId})]}})).statusCode).toBe(200);
    const result=await app.inject({url:`/api/analytics?machine=${encodeURIComponent(machine)}`,headers:bearer(keyA)});
    expect(result.statusCode).toBe(200);expect(result.json().summary.calls).toBe(1);expect(result.json().machineGroups[0].id).toBe(machine);
  });
  test("pricing overrides select immutable effective rules and preserve original measurements",async()=>{
    const result=await app.inject({method:"POST",url:"/api/prices",headers:{...origin,cookie},payload:{provider:"openai",model:"test-model",effectiveAt:0,input:1,output:2,cacheRead:0.5,cacheWrite:0}});expect(result.statusCode).toBe(200);
    const result2=await app.inject({url:`/api/analytics?sessionId=${sessionId}`,headers:bearer(keyA)});expect(Number(result2.json().summary.market_cost)).toBeCloseTo((130+(20+4)*2+40*.5)/1000000,8);expect(Number(result2.json().summary.cost)).toBe(.001);
    const records=(await app.inject({url:`/api/entities/step?sessionId=${sessionId}`,headers:bearer(keyA)})).json();expect(records.items[0].data.cost).toBe(0.001);
    const missingCache=event({sessionId,kind:"step",entityId:"part_no_cache",messageId:"msg_no_cache",data:{provider:"openai",model:"cache-model",inputTokens:100,outputTokens:10,cacheReadTokens:null,cacheWriteTokens:null,usageSemantics:"opencode-exclusive-input",costSource:"opencode-estimate"}});
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[missingCache]}});
    await app.inject({method:"POST",url:"/api/prices",headers:{...origin,cookie},payload:{provider:"openai",model:"cache-model",effectiveAt:0,input:1,output:2,cacheRead:.5,cacheWrite:.5}});
    const unknownCost=await app.inject({url:`/api/analytics?sessionId=${sessionId}&model=cache-model`,headers:bearer(keyA)});
    expect(unknownCost.json().summary.cost).toBeNull();expect(unknownCost.json().summary.unknown_cost_calls).toBe(1);expect(unknownCost.json().summary.market_cost).toBeNull();
  });
  test("invitations are email-bound and single-use, and key reveal requires a password",async()=>{
    const email=`invited-${randomUUID()}@example.test`;
    const invite=await app.inject({method:"POST",url:"/api/invitations",headers:{...origin,cookie},payload:{email}});expect(invite.statusCode).toBe(200);
    const code=new URL(invite.json().url).searchParams.get("invite");
    const bad=await app.inject({method:"POST",url:"/api/auth/accept-invite",headers:origin,payload:{email:"wrong@example.test",password,invite:code}});expect(bad.statusCode).toBe(400);
    const good=await app.inject({method:"POST",url:"/api/auth/accept-invite",headers:origin,payload:{email,password,invite:code}});expect(good.statusCode).toBe(200);
    expect((await app.inject({method:"POST",url:"/api/auth/accept-invite",headers:origin,payload:{email,password,invite:code}})).statusCode).toBe(400);
    const keys=(await app.inject({url:"/api/keys",headers:{cookie}})).json();const id=keys[0].id;
    expect((await app.inject({method:"POST",url:`/api/keys/${id}/reveal`,headers:{...origin,cookie},payload:{password:"incorrect"}})).statusCode).toBe(403);
    expect((await app.inject({method:"POST",url:`/api/keys/${id}/reveal`,headers:{...origin,cookie},payload:{password}})).json().key).toBe(keyA);
    await pool.query("DELETE FROM users WHERE email=$1",[email]);
  });
  test("MCP requires scoped bearer auth and answers bounded tenant queries",async()=>{
    expect((await app.inject({method:"POST",url:"/mcp",headers:origin,payload:{jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"test",version:"1"}}}})).statusCode).toBe(401);
    const headers={...bearer(keyA),"content-type":"application/json",accept:"application/json, text/event-stream"};
    const init=await app.inject({method:"POST",url:"/mcp",headers,payload:{jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"test",version:"1"}}}});expect(init.statusCode).toBe(200);expect(init.json().result.serverInfo.name).toBe("opencode-observatory");
    const result=await app.inject({method:"POST",url:"/mcp",headers,payload:{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:"usage_summary",arguments:{sessionId,model:"test-model"}}}});expect(result.statusCode).toBe(200);expect(JSON.parse(result.json().result.content[0].text).summary.calls).toBe(1);
  });
  test("revoked keys cannot upload queued data",async()=>{
    const key=await app.inject({method:"POST",url:"/api/keys",headers:{...origin,cookie},payload:{name:"temporary",scopes:["ingest"]}});
    expect((await app.inject({method:"DELETE",url:`/api/keys/${key.json().id}`,headers:{...origin,cookie}})).statusCode).toBe(200);
    expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(key.json().key),payload:{events:[event()]}})).statusCode).toBe(401);
  });
  test("error breakdown returns sanitized, filterable provider failure categories",async()=>{
    const failure=event({sessionId,kind:"attempt",entityId:"attempt_failure",data:{provider:"openai",model:"failed-model",status:"failed",errorType:"rate_limit",errorCode:"rate_limit_exceeded",errorMessage:"Provider rate limit exceeded",httpStatus:429,retryable:true}});
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[failure]}});
    const result=await app.inject({url:`/api/errors?sessionId=${sessionId}&model=failed-model`,headers:bearer(keyA)});
    expect(result.statusCode).toBe(200);expect(result.json().items[0].error_type).toBe("rate_limit");expect(result.json().items[0].occurrences).toBe(1);expect(result.json().items[0].retryable).toBe(1);
  });
  test("hourly and per-model series reconcile with totals, including empty intervals",async()=>{
    const from=Date.UTC(2026,9,1),to=from+86400000,session="ses_series";
    const first=event({sessionId:session,entityId:"series_a",messageId:"message_series_a",observedAt:from+1000,data:{provider:"openai",model:"gpt-5.5",inputTokens:100,cacheReadTokens:40,cacheWriteTokens:0,outputTokens:20,reasoningTokens:4,usageSource:"opencode",usageSemantics:"opencode-exclusive-input",cost:0,status:"completed"}});
    const second=event({...first,eventId:randomUUID(),entityId:"series_b",messageId:"message_series_b",observedAt:from+4*3600000,data:{...first.data,model:"gpt-5.4",inputTokens:200}});
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[first,second]}});
    const r=(await app.inject({url:`/api/analytics?sessionId=${session}&from=${from}&to=${to}`,headers:bearer(keyA)})).json();
    expect(r.timeframe.bucket).toBe("hour");expect(r.series).toHaveLength(24);expect(r.series[1].total_tokens).toBe(0);expect(r.summary.total_tokens).toBe(428);
    expect(r.series.reduce((sum:number,p:any)=>sum+(p.total_tokens??0),0)).toBe(428);expect(r.modelSeries.reduce((sum:number,m:any)=>sum+m.series.reduce((n:number,p:any)=>n+(p.total_tokens??0),0),0)).toBe(428);
    expect(r.summary.market_cost).toBeGreaterThan(0);expect(r.providerGroups[0].account_count).toBe(0);expect(r.accountGroups[0].label).toContain("unassigned");
  });
  test("three provider accounts remain distinct; assignments are explicit and invalidate cached analytics",async()=>{
    const session="ses_accounts",events=["a","b","c"].map(id=>event({sessionId:session,entityId:`account_${id}`,messageId:`message_account_${id}`,data:{...event().data,provider:"google",model:"gemini-3.8-flash",account:`hmac:${id}`,credential:`hmac:key_${id}`,accountSource:"observed"}}));
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events}});
    const before=(await app.inject({url:`/api/analytics?sessionId=${session}&groupBy=account`,headers:bearer(keyA)})).json();expect(before.groups).toHaveLength(3);expect(before.providerGroups[0].account_count).toBe(3);expect(before.credentialGroups).toHaveLength(3);
    const drill=(await app.inject({url:`/api/entities/step?sessionId=${session}&account=${encodeURIComponent("google/hmac:b")}`,headers:bearer(keyA)})).json();expect(drill.total).toBe(1);expect(drill.items[0].data.account).toBe("hmac:b");
    const unassigned=event({sessionId:"ses_assign",entityId:"assign",data:{...event().data,provider:"google",model:"gemini-3.8-flash"}});await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[unassigned]}});
    expect((await app.inject({url:"/api/analytics?sessionId=ses_assign&groupBy=account",headers:bearer(keyA)})).json().groups[0].attribution).toBe("unassigned");
    const assignment=await app.inject({method:"POST",url:"/api/account-assignments",headers:{...origin,cookie},payload:{provider:"google",label:"Historical personal",from:0,to:null,installationId:unassigned.installationId}});expect(assignment.statusCode).toBe(200);
    const after=(await app.inject({url:"/api/analytics?sessionId=ses_assign&groupBy=account",headers:bearer(keyA)})).json();expect(after.groups[0].attribution).toBe("assigned");expect(after.groups[0].label).toContain("Historical personal");expect(after.summary.credential_count).toBe(0);
    const assignedDrill=(await app.inject({url:`/api/entities/step?sessionId=ses_assign&account=${encodeURIComponent(after.groups[0].id)}`,headers:bearer(keyA)})).json();expect(assignedDrill.total).toBe(1);
    expect((await app.inject({url:"/api/analytics?sessionId=ses_assign&groupBy=account",headers:bearer(keyB)})).json().summary.calls).toBe(0);
  });
  test("grouped timelines reconcile calls, tokens and costs; Antigravity is separate from Google",async()=>{
    const session="ses_grouped_charts",from=Date.UTC(2026,9,1),to=from+86400000;
    const definitions=[
      ["google","antigravity-gemini-3.8-flash","a","desk"],
      ["google","antigravity-claude-sonnet-4-6","b","laptop"],
      ["google","gemini-3.8-flash","a","desk"],
      ["openai","gpt-5.5","a","laptop"]
    ];
    const events=definitions.map(([provider,model,account,machine],i)=>event({sessionId:session,machine,entityId:`grouped_${i}`,messageId:`grouped_message_${i}`,observedAt:from+i*3600000,data:{...event().data,provider,model,account:`hmac:${account}`,credential:`hmac:key_${account}`,accountSource:"observed",cost:i===3?null:.1*(i+1)}}));
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events}});
    const query=`/api/analytics?sessionId=${session}&from=${from}&to=${to}`;
    for(const grouping of ["model","provider","account","credential","machine"]){
      const r=(await app.inject({url:`${query}&groupBy=${grouping}`,headers:bearer(keyA)})).json();
      expect(r.groupBy).toBe(grouping);expect(r.summary.calls).toBe(4);
      for(const metric of ["calls","total_tokens","cost","unknown_cost_calls"]){
        const sum=r.groupSeries.reduce((n:number,g:any)=>n+g.series.reduce((total:number,p:any)=>total+(p[metric]??0),0),0);
        expect(sum).toBeCloseTo(r.summary[metric]);
      }
      for(const g of r.groupSeries){expect(g.series).toHaveLength(24);expect(g.series[10].calls).toBe(0);expect(g.series[10].cost).toBe(0);}
    }
    const providers=(await app.inject({url:`${query}&groupBy=provider`,headers:bearer(keyA)})).json();
    expect(providers.groups).toHaveLength(3);expect(providers.groups.find((g:any)=>g.id==="antigravity").calls).toBe(2);
    for(const [provider,count] of [["antigravity",2],["google",1]]){
      const r=(await app.inject({url:`${query}&provider=${provider}&groupBy=provider`,headers:bearer(keyA)})).json();
      expect(r.summary.calls).toBe(count);expect(r.groups).toHaveLength(1);expect(r.groups[0].id).toBe(provider);
    }
    const account=(await app.inject({url:`${query}&account=google%2Fhmac%3Ab&groupBy=account`,headers:bearer(keyA)})).json();
    expect(account.groups).toHaveLength(1);expect(account.groupSeries).toHaveLength(1);expect(account.summary.calls).toBe(1);
    const machine=(await app.inject({url:`${query}&machine=desk&groupBy=machine`,headers:bearer(keyA)})).json();
    expect(machine.groups).toHaveLength(1);expect(machine.groupSeries[0].id).toBe("desk");expect(machine.summary.calls).toBe(2);
  });
  test("numeric sorting applies before pagination and sessions sum mixed-model canonical usage",async()=>{
    const session="ses_sort",rows=[1,20,3].map(n=>event({sessionId:session,kind:"tool",entityId:`sort_${n}`,messageId:null,data:{tool:"bash",durationMs:n,status:"completed"}}));
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:rows}});
    const r=(await app.inject({url:`/api/entities/tool?sessionId=${session}&sortBy=durationMs&sortDir=desc&limit=1&offset=1`,headers:bearer(keyA)})).json();expect(r.items[0].data.durationMs).toBe(3);
    expect((await app.inject({url:"/api/entities/tool?sortBy=not_a_column",headers:bearer(keyA)})).statusCode).toBe(400);
    const sessionEvent=event({kind:"session",entityId:"ses_series",sessionId:"ses_series",messageId:null,data:{status:"completed",cost:99,inputTokens:999,outputTokens:999}});await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[sessionEvent]}});
    const s=(await app.inject({url:"/api/entities/session?sessionId=ses_series",headers:bearer(keyA)})).json().items[0];expect(s.data.totalTokens).toBe(428);expect(s.data.cost).toBe(0);expect(s.data.marketCost).toBeGreaterThan(0);
  });
  test("OAuth without a provider key is distinct from unknown historical key identity",async()=>{
    const session="ses_oauth_keys",base=event().data;
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[event({sessionId:session,entityId:"oauth_known",data:{...base,account:"hmac:oauth_account",authType:"oauth",accountSource:"observed"}}),event({sessionId:session,entityId:"oauth_historical",historical:true,data:base})]}});
    const r=(await app.inject({url:`/api/analytics?sessionId=${session}`,headers:bearer(keyA)})).json();
    expect(r.credentialGroups).toHaveLength(2);expect(r.summary.credential_count).toBe(0);expect(r.credentialGroups.find((g:any)=>g.credential_kind==="oauth").label).toContain("OAuth");
    expect((await app.inject({url:`/api/entities/step?sessionId=${session}&credential=openai%2Foauth`,headers:bearer(keyA)})).json().total).toBe(1);
  });
  test("imported errors deduplicate message copies, paginate full totals, and use qualified account filters",async()=>{
    const session="ses_error_history",data={provider:"google",model:"error-fixture",status:"failed" as const,errorType:"rate_limit",httpStatus:429,retryable:true};
    const message=event({sessionId:session,kind:"message",entityId:"msg_hist_error",messageId:"msg_hist_error",historical:true,data});
    const error=event({...message,eventId:randomUUID(),kind:"error",entityId:"message:msg_hist_error"});
    const cancellation=event({sessionId:session,kind:"error",entityId:"cancel_hist",historical:true,data:{...data,status:"cancelled",errorType:"cancelled",retryable:false}});
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[message,error,cancellation]}});
    const r=(await app.inject({url:`/api/errors?sessionId=${session}&limit=1&offset=1`,headers:bearer(keyA)})).json();expect(r.total).toBe(2);expect(r.items).toHaveLength(1);expect(r.summary.occurrences).toBe(2);expect(r.summary.failed).toBe(1);expect(r.summary.cancelled).toBe(1);expect(r.summary.historical).toBe(2);
    const assigned=await app.inject({method:"POST",url:"/api/account-assignments",headers:{...origin,cookie},payload:{provider:"google",label:"Error history",installationId:message.installationId,from:message.observedAt}});expect(assigned.statusCode).toBe(200);
    const rule=(await app.inject({url:"/api/account-assignments",headers:{cookie}})).json().find((x:any)=>x.label==="Error history");
    expect((await app.inject({url:`/api/errors?sessionId=${session}&account=${encodeURIComponent(`google/${rule.account}`)}`,headers:bearer(keyA)})).json().summary.occurrences).toBe(2);
    expect((await app.inject({url:`/api/errors?sessionId=${session}`,headers:bearer(keyB)})).json().total).toBe(0);
  });
  test("request usage recovery is one-to-one, labeled, sorted before pagination, and preserves stored counters",async()=>{
    const session="ses_attempt_recovery",now=Date.now(),events:any[]=[];
    for(let i=0;i<2;i++){
      const id=`recovery_${i}`,end=now+i*10000,usage={...event().data,totalTokens:100+i*100,inputTokens:76+i*100,cacheReadTokens:0,cost:.01+i*.01};
      events.push(event({sessionId:session,kind:"message",entityId:`msg_${id}`,messageId:`msg_${id}`,revision:end+5,data:{...usage,parentMessageId:`user_${id}`}}));
      events.push(event({sessionId:session,kind:"step",entityId:`step_${id}`,messageId:`msg_${id}`,revision:end+5,data:usage}));
      events.push(event({sessionId:session,kind:"attempt",entityId:`attempt_${id}`,messageId:`user_${id}`,data:{provider:"openai",model:"test-model",status:"completed",startedAt:end-2000,endedAt:end,durationMs:2000,usageSource:"unavailable",...(i===0?{cost:.99,costSource:"provider" as const}:{})}}));
    }
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events}});
    const r=(await app.inject({url:`/api/entities/attempt?sessionId=${session}&sortBy=totalTokens&limit=1`,headers:bearer(keyA)})).json();expect(r.items[0].data.totalTokens).toBe(200);expect(r.items[0].data.usageProvenance).toBe("lifecycle-correlated");expect(r.summary.known_usage).toBe(2);expect(r.summary.total_tokens).toBe(300);
    const all=(await app.inject({url:`/api/entities/attempt?sessionId=${session}`,headers:bearer(keyA)})).json();expect(all.items.find((row:any)=>row.entity_id==="attempt_recovery_0").data.cost).toBe(.99);expect(all.items.find((row:any)=>row.entity_id==="attempt_recovery_0").data.costSource).toBe("provider");
    const stored=await tenant(userA,async(db:any)=>(await db.query("SELECT data FROM entities WHERE user_id=$1 AND session_id=$2 AND kind='attempt'",[userA,session])).rows);expect(stored.every((row:any)=>row.data.totalTokens===undefined)).toBe(true);
    const ambiguous=event({sessionId:session,kind:"step",entityId:"duplicate_recovery_step",messageId:"msg_recovery_1",revision:now+10005,data:event().data});
    await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyA),payload:{events:[ambiguous]}});
    const after=(await app.inject({url:`/api/entities/attempt?sessionId=${session}`,headers:bearer(keyA)})).json();expect(after.summary.known_usage).toBe(1);expect(after.items.find((row:any)=>row.entity_id==="attempt_recovery_1").data.totalTokens).toBeNull();
  });
  describe("public analytics",()=>{
    const keys=["PUBLIC_ANALYTICS_TENANT_ID","PUBLIC_ANALYTICS_PROVIDER_LABELS","PUBLIC_ANALYTICS_MODEL_LABELS"] as const;
    const withEnv=async(values:Partial<Record<typeof keys[number],string|undefined>>,run:()=>Promise<void>)=>{
      const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]])) as Record<string,string|undefined>;
      try{for(const key of keys){const value=values[key];if(value===undefined)delete process.env[key];else process.env[key]=value;}await run();}
      finally{for(const key of keys){const value=saved[key];if(value===undefined)delete process.env[key];else process.env[key]=value;}}
    };
    const providerLabels={openai:"OpenAI",google:"Google"};
    const modelLabels={"openai/test-model":"Test Model","google/gemini-3.8-flash":"Gemini 3.8 Flash","openai/boundary-model":"Boundary Model"};
    const enabled=(overrides:Partial<Record<typeof keys[number],string|undefined>>={})=>({
      PUBLIC_ANALYTICS_TENANT_ID:userC,
      PUBLIC_ANALYTICS_PROVIDER_LABELS:JSON.stringify(providerLabels),
      PUBLIC_ANALYTICS_MODEL_LABELS:JSON.stringify(modelLabels),
      ...overrides,
    });
    const metrics=["calls","input_tokens","output_tokens","reasoning_tokens","cache_read_tokens","cache_write_tokens","prompt_tokens","completion_tokens","total_tokens","cost","market_cost","cache_savings","savings","failures","imported_calls","unknown_cost_calls","unknown_market_calls","unknown_usage_calls","known_cache_calls","cache_hit_calls","cache_reuse_ratio","cache_hit_ratio","p50_ms","p95_ms","p50_output_tokens","p95_output_tokens"];
    const seriesMetrics=metrics.filter(key=>!key.startsWith("p50_")&&!key.startsWith("p95_"));
    const top=["contextDistribution","contextPercentiles","groupBy","groupSeries","groups","modelGroups","outputDistribution","providerGroups","series","summary","timeframe","transport"];
    // The first ingest for a tenant defers its warranted full rebuild to the
    // background worker; tests wait for that worker before reading publicly.
    const settle=async()=>{const {rebuildUsage}=await import("../apps/server/src/rollups.js");await rebuildUsage(userC);};

    test("is disabled by default, fails closed on invalid opt-in, and leaves private auth unchanged",async()=>{
      await withEnv({PUBLIC_ANALYTICS_TENANT_ID:undefined,PUBLIC_ANALYTICS_PROVIDER_LABELS:undefined,PUBLIC_ANALYTICS_MODEL_LABELS:undefined},async()=>{
        expect((await app.inject("/api/public/analytics")).statusCode).toBe(404);
        expect((await app.inject("/api/analytics")).statusCode).toBe(401);
      });
      await withEnv({PUBLIC_ANALYTICS_TENANT_ID:"not-a-tenant",PUBLIC_ANALYTICS_PROVIDER_LABELS:JSON.stringify(providerLabels),PUBLIC_ANALYTICS_MODEL_LABELS:JSON.stringify(modelLabels)},async()=>{
        expect((await app.inject("/api/public/analytics")).statusCode).toBe(404);
      });
      await withEnv(enabled({PUBLIC_ANALYTICS_MODEL_LABELS:"not-json"}),async()=>{
        expect((await app.inject("/api/public/analytics")).statusCode).toBe(404);
      });
    });

    test("publishes every provider and model without an allowlist, hides identities, and honors filters",async()=>{
      const now=Date.now(),installationId=randomUUID(),session=`ses_public_${randomUUID()}`;
      const base=event().data;
      const mappedOpenai=event({installationId,sessionId:session,entityId:"pub_openai",machine:"private-machine",observedAt:now-3*3600000,data:{...base,provider:"openai",model:"test-model",account:"hmac:leak-account",credential:"hmac:leak-key"}});
      const mappedGoogle=event({installationId,sessionId:session,entityId:"pub_google",machine:"private-machine",observedAt:now-2*3600000,data:{...base,provider:"google",model:"gemini-3.8-flash",account:"hmac:leak-account",credential:"hmac:leak-key"}});
      const unmapped=event({installationId,sessionId:session,entityId:"pub_private",machine:"private-machine",observedAt:now-3600000,data:{...base,provider:"local-endpoint",model:"private-model",account:"hmac:leak-account",credential:"hmac:leak-key"}});
      const attempt=event({installationId,sessionId:session,kind:"attempt",entityId:"pub_attempt",messageId:"msg_pub_attempt",observedAt:now-1800000,data:{...base,provider:"openai",model:"test-model",purpose:"chat",contextLimit:200,firstOutputMs:120,durationMs:200}});
      expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyC),payload:{events:[mappedOpenai,mappedGoogle,unmapped,attempt]}})).statusCode).toBe(200);
      await settle();
      // A different tenant has the same mapped raw model; it must not contribute.
      expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyB),payload:{events:[event({sessionId:`ses_other_${randomUUID()}`,observedAt:now-60000})]}})).statusCode).toBe(200);
      await withEnv(enabled(),async()=>{
        const response=await app.inject("/api/public/analytics");expect(response.statusCode).toBe(200);
        const body=response.json();
        expect(Object.keys(body).sort()).toEqual([...top].sort());
        expect(Object.keys(body.summary).sort()).toEqual([...metrics].sort());
        expect(Object.keys(body.timeframe).sort()).toEqual(["bucket","endExclusive","from","timezone","to"]);
        expect(Object.keys(body.transport).sort()).toEqual(["attempts","cancelled","failed","first_output_ms"]);
        expect(Object.keys(body.contextPercentiles).sort()).toEqual(["p50_ratio","p95_ratio"]);
        expect(body.summary.calls).toBe(3);
        expect(body.summary.account_count).toBeUndefined();expect(body.summary.credential_count).toBeUndefined();
        expect(body.providerGroups.map((group:any)=>group.label).sort()).toEqual(["Google","OpenAI","local-endpoint"].sort());
        expect(body.providerGroups.map((group:any)=>group.id)).toContain("local-endpoint");
        expect(body.modelGroups.map((group:any)=>group.label).sort()).toEqual(["Gemini 3.8 Flash","Test Model","private-model"].sort());
        expect(body.groups[0]).toBeDefined();
        expect(Object.keys(body.groups[0]).sort()).toEqual(["id","label","provider",...metrics].sort());
        expect(Object.keys(body.providerGroups[0]).sort()).toEqual(["id","label",...metrics].sort());
        expect(Object.keys(body.series[0]).sort()).toEqual(["time",...seriesMetrics].sort());
        expect(Object.keys(body.groupSeries[0]).sort()).toEqual(["id","label","provider","series"].sort());
        expect(body.transport.attempts).toBeNull();
        expect(body.contextDistribution).toEqual([]);
        expect(body.contextPercentiles.p50_ratio).toBeNull();
        const text=JSON.stringify(body);
        for(const secret of ["private-machine","hmac:leak-account","hmac:leak-key",userC,keyC,"account_count","credential_count","accountGroups","credentialGroups"])expect(text).not.toContain(secret);
        const openai=(await app.inject("/api/public/analytics?provider=OpenAI")).json();expect(openai.summary.calls).toBe(1);expect(openai.groups.map((g:any)=>g.label)).toEqual(["Test Model"]);
        const privateModel=(await app.inject("/api/public/analytics?model=private-model")).json();expect(privateModel.summary.calls).toBe(1);expect(privateModel.providerGroups.map((g:any)=>g.label)).toEqual(["local-endpoint"]);
        const intersection=(await app.inject("/api/public/analytics?provider=OpenAI&model=private-model")).json();expect(intersection.summary.calls).toBe(0);
        for(const url of ["/api/public/analytics?account=hmac%3Aleak-account","/api/public/analytics?machine=private-machine","/api/public/analytics?groupBy=account","/api/public/analytics?foo=1"]){
          expect((await app.inject(url)).statusCode).toBe(400);
        }
      });
    });

    test("requires only the tenant opt-in and publishes raw identifiers without label maps",async()=>{
      const now=Date.now(),installationId=randomUUID(),session=`ses_raw_${randomUUID()}`,base=event().data;
      expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyC),payload:{events:[event({installationId,sessionId:session,entityId:"pub_raw",observedAt:now-2*3600000,data:{...base,provider:"raw-provider",model:"raw-model"}})]}})).statusCode).toBe(200);
      await settle();
      await withEnv({PUBLIC_ANALYTICS_TENANT_ID:userC,PUBLIC_ANALYTICS_PROVIDER_LABELS:undefined,PUBLIC_ANALYTICS_MODEL_LABELS:undefined},async()=>{
        const body=(await app.inject("/api/public/analytics")).json();
        expect(body.providerGroups.map((group:any)=>group.label)).toContain("raw-provider");
        expect(body.modelGroups.map((group:any)=>group.label)).toContain("raw-model");
        const filtered=(await app.inject("/api/public/analytics?provider=raw-provider&model=raw-model")).json();
        expect(filtered.summary.calls).toBe(1);
      });
    });

    test("enforces a rolling seven-day [from,to) window with strict timestamps",async()=>{
      const now=Date.now(),week=7*86400000,installationId=randomUUID(),session=`ses_boundary_${randomUUID()}`,base=event().data;
      const make=(id:string,time:number)=>event({installationId,sessionId:session,entityId:id,observedAt:time,data:{...base,provider:"openai",model:"boundary-model"}});
      expect((await app.inject({method:"POST",url:"/api/ingest",headers:bearer(keyC),payload:{events:[make("boundary_old",now-week-1),make("boundary_edge",now-week),make("boundary_recent",now-1000),make("boundary_now",now),make("boundary_future",now+1)]}})).statusCode).toBe(200);
      await settle();
      await withEnv(enabled(),async()=>{
        const {publicAnalytics}=await import("../apps/server/src/public-analytics.js");
        const publicUrl=(query:Record<string,unknown>)=>{const params=new URLSearchParams();for(const [key,value] of Object.entries(query))if(value!==undefined)params.set(key,String(value));return `/api/public/analytics?${params}`;};
        const result=await publicAnalytics({model:"Boundary Model"}, {now});
        expect(result.timeframe.from%3600000).toBe(0);
        expect(result.timeframe.to%3600000).toBe(0);
        expect(result.timeframe.bucket).toBe("hour");
        expect(result.timeframe.from).toBeGreaterThanOrEqual(now-week);
        expect(result.timeframe.to).toBeLessThanOrEqual(now);
        expect(result.summary.calls).toBe(0);
        await expect(publicAnalytics({model:"Boundary Model",from:now-1000}, {now})).rejects.toThrow();
        for(const query of [
          {model:"Boundary Model",from:now-week-1},
          {model:"Boundary Model",to:now+60000},
          {model:"Boundary Model",from:now,to:now},
          {model:"Boundary Model",to:now-week},
          {model:"Boundary Model",from:"-1"},
          {model:"Boundary Model",from:"1.5"},
          {model:"Boundary Model",from:"0x10"},
          {model:"Boundary Model",groupBy:"account"},
          {model:"Boundary Model",provider:"x".repeat(121)},
        ]){const url=publicUrl(query),status=(await app.inject(url)).statusCode;if(status!==400)throw new Error(`Expected 400 for ${url}, got ${status}`);}
      });
    });

    test("returns 503 while rollups are stale and never starts an inline rebuild",async()=>{
      const installationId=randomUUID();
      await tenant(userC,async(db:any)=>{
        await db.query("INSERT INTO usage_rollup_state(user_id,ready) VALUES($1,false) ON CONFLICT(user_id) DO UPDATE SET ready=false",[userC]);
        await db.query("INSERT INTO usage_dirty(user_id,installation_id,kind,entity_id) VALUES($1,$2,'step','stale-public-test') ON CONFLICT DO NOTHING",[userC,installationId]);
      });
      await withEnv(enabled(),async()=>{
        const response=await app.inject("/api/public/analytics");expect(response.statusCode).toBe(503);expect(response.headers["retry-after"]).toBeDefined();
        const state=await tenant(userC,async(db:any)=>({
          rollup:(await db.query("SELECT ready FROM usage_rollup_state WHERE user_id=$1",[userC])).rows[0],
          dirty:(await db.query("SELECT count(*)::int AS n FROM usage_dirty WHERE user_id=$1",[userC])).rows[0].n,
        }));
        expect(state.rollup.ready).toBe(false);expect(state.dirty).toBe(1);
      });
      const {refreshUsage}=await import("../apps/server/src/rollups.js");
      await tenant(userC,(db:any)=>refreshUsage(db,userC,true));
      await withEnv(enabled(),async()=>{expect((await app.inject("/api/public/analytics")).statusCode).toBe(200);});
    });
  });

  test("bootstrapAdmin is safe, idempotent, and does not overwrite existing administrators",async()=>{
    const { bootstrapAdmin } = await import("../apps/server/src/security.js");
    const logs: string[] = [];
    const log = (msg: string) => logs.push(msg);
    process.env.ADMIN_EMAIL = "newadmin@example.test";
    process.env.ADMIN_PASSWORD = "short";
    await bootstrapAdmin(log);
    expect(logs.some(l => l.includes("at least 12 characters"))).toBe(true);

    process.env.ADMIN_PASSWORD = "long-secure-password-123";
    logs.length = 0;
    await bootstrapAdmin(log);
    // Since userA already exists as admin in the test DB, it must gracefully skip
    const check = await pool.query("SELECT email FROM users WHERE email='newadmin@example.test'");
    expect(check.rowCount).toBe(0);
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
  });
});
