import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { root } from "../src/config.ts";
import { Registry } from "../src/registry.ts";
import type { Entry } from "../src/memo.ts";
test("append and status changes replace complete snapshots, and dry runs leave disk intact",async()=>{
  const dir = await mkdtemp(join(root,"keeper","test-registry-"));
  try {
    const path = join(dir,"registry.json"); await writeFile(path,"[]");
    const r = new Registry(path,false); await r.load();
    const e:Entry = {v:1,k:"mirror",m:"m1",pm:{slug:"s",token:"t",cond:"c"},g:"g",label:"A",status:"aligning"};
    const original = await stat(path,{bigint:true});
    await r.append(e);
    assert.notEqual((await stat(path,{bigint:true})).ino,original.ino);
    assert.deepEqual(JSON.parse(await readFile(path,"utf8")),[e]);
    await Promise.all([r.append(e),r.append({...e,m:"m2"}),r.append({...e,m:"m3"})]);
    await r.status(["m1","m2"],"tracking","group funded");
    const dry = new Registry(path,true); await dry.load(); await dry.status(["m1"],"manual","ambiguous");
    await r.load(); assert.deepEqual(r.entries.map(e=>e.status),["tracking","tracking","aligning"]);
    assert.deepEqual(await readdir(dir),["registry.json"]);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
test("status memos survive an interrupted publish and every changed group leg gets its own memo",async t=>{
  const dir=await mkdtemp(join(root,"keeper","test-status-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,"registry.json");
  const e:Entry={v:1,k:"mirror",m:"first",pm:{slug:"s",token:"t",cond:"c"},g:"group",label:"A",status:"opening"};
  const failed=new Registry(path,false,async()=>{throw new Error("429");});
  await assert.rejects(failed.append(e,{...e,m:"second"}),/429/);
  const memos:import("../src/memo.ts").StatusMemo[]=[];
  const r=new Registry(path,false,async memo=>{memos.push(memo);});await r.load();
  await r.status(["first","second"],"aligning","legs attached");await r.status(["first","second"],"aligning","same");
  await r.status(["first","second"],"tracking","full funding");await r.status(["first"],"settled","winnings claimed");
  await r.status(["second"],"manual","missing slot");
  assert.deepEqual(memos.map(m=>[m.m,m.status]),[["first","opening"],["second","opening"],["first","aligning"],["second","aligning"],
    ["first","tracking"],["second","tracking"],["first","settled"],["second","manual"]]);
  assert.ok(memos.every(m=>m.v===1 && m.k==="status" && !!m.why && Buffer.byteLength(JSON.stringify(m))<=566));
  await r.load();assert.ok(r.entries.every(e=>!e.statusMemo));
});
