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
    await r.status(["m1","m2"],"tracking");
    const dry = new Registry(path,true); await dry.load(); await dry.status(["m1"],"manual");
    await r.load(); assert.deepEqual(r.entries.map(e=>e.status),["tracking","tracking","aligning"]);
    assert.deepEqual(await readdir(dir),["registry.json"]);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
