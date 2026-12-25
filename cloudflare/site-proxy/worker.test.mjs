import test from 'node:test';
import assert from 'node:assert/strict';
import worker from './worker.mjs';
const env={SITE_ORIGIN:'https://sites-origin.up.railway.app',SITE_PROXY_SECRET:'a'.repeat(64)};
test('proxy uses fixed Railway host, replaces forged credentials, preserves Origin and POST, never caches',async()=>{
  const original=globalThis.fetch;
  try{
    globalThis.fetch=async(url,options)=>{
      assert.equal(url.href,'https://sites-origin.up.railway.app/s/restaurant/reserve?date=2026-12-26');
      assert.equal(options.headers.get('x-tablefolk-host'),'www.restaurant.com');
      assert.equal(options.headers.get('x-tablefolk-proxy-key'),env.SITE_PROXY_SECRET);
      assert.equal(options.headers.get('cookie'),null);assert.equal(options.headers.get('authorization'),null);
      assert.equal(options.headers.get('x-forwarded-host'),null);assert.equal(options.headers.get('origin'),'https://www.restaurant.com');
      assert.equal(await new Response(options.body).text(),'name=guest');assert.equal(options.redirect,'manual');
      return new Response(null,{status:303,headers:{location:'/r/token','set-cookie':'private=1'}});
    };
    const response=await worker.fetch(new Request('https://www.restaurant.com/s/restaurant/reserve?date=2026-12-26',{method:'POST',body:'name=guest',headers:{origin:'https://www.restaurant.com','x-tablefolk-host':'other.com','x-tablefolk-proxy-key':'forged',cookie:'merchant=session',authorization:'Bearer secret','x-forwarded-host':'evil.com'}}),env);
    assert.equal(response.status,303);assert.equal(response.headers.get('location'),'/r/token');assert.equal(response.headers.get('set-cookie'),null);assert.equal(response.headers.get('cache-control'),'no-store');
  }finally{globalThis.fetch=original;}
});
test('configuration and loop failures fail closed',async()=>{
  assert.equal((await worker.fetch(new Request('https://www.restaurant.com/'),{})).status,503);
  assert.equal((await worker.fetch(new Request(env.SITE_ORIGIN),env)).status,421);
  assert.equal((await worker.fetch(new Request('http://www.restaurant.com/'),env)).status,308);
});
