import test from "node:test";
import assert from "node:assert/strict";
import { action, encodeMemo, shortName, type Mapping } from "../src/memo.ts";
test("mapping and action memos round trip the web contract and count UTF-8 bytes",()=>{
  const map: Mapping = {v:1,k:"mirror",m:"pubkey",pm:{slug:"event",token:"101",cond:"cond"},g:null,label:"Up"};
  assert.deepEqual(JSON.parse(encodeMemo(map)),map);
  for (const k of ["create","deposit","trade","settle","claim","redeem"] as const) {
    const a = action(k,map.m,"test",.555555,.12345,k==="trade"?.333333:null);
    assert.deepEqual(JSON.parse(encodeMemo(a)),{v:1,k,m:"pubkey",why:"test",ref:.5556,pool:.1235,after:k==="trade"?.3333:null});
  }
  for (const k of ["claim","redeem","settle"] as const) assert.equal(action(k,"m","maintenance",null,.5,null).ref,null);
  for (const k of ["create","trade","deposit"] as const) assert.throws(()=>action(k,"m","",null,.5,null),/reference/);
  const status={v:1,k:"status",m:"m",status:"manual",why:"expired before creation"} as const;
  assert.deepEqual(JSON.parse(encodeMemo(status)),status);
  assert.throws(()=>encodeMemo({...status,why:"x".repeat(566)}),/566/);
  const empty = {...map,label:""};
  const limit = "x".repeat(566-Buffer.byteLength(encodeMemo(empty)));
  assert.equal(Buffer.byteLength(encodeMemo({...empty,label:limit})),566);
  assert.throws(()=>encodeMemo({...map,label:limit+"é"}),/566/);
  assert.equal(shortName("🐱".repeat(17)),"🐱".repeat(16)); assert.throws(()=>action("trade","m","why",NaN,.5,null));
});
