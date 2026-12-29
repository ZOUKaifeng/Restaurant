import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleAuth } from 'google-auth-library';
import { googlePhotoProvider } from '../src/photo-provider.js';

const settings={project:'photo-test-project',location:'global',model:'gemini-nano-banana-3'};
const input=[{bytes:Buffer.from('fixture'),mime:'image/png'}];
test('Google 图片请求使用固定模型、一次请求、来源与真实 usage，失败不重试',async t=>{
  t.mock.method(GoogleAuth.prototype,'getAccessToken',async()=> 'fixture-token');
  const previous=process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  try {
    let calls=0;
    const mocked=t.mock.method(globalThis,'fetch',async(url: string | URL | Request, init?: RequestInit)=>{
      calls++; assert.equal(String(url),'https://aiplatform.googleapis.com/v1/projects/photo-test-project/locations/global/publishers/google/models/gemini-nano-banana-3:generateContent');
      const body=JSON.parse(String(init!.body));
      assert.equal(body.generationConfig.imageConfig.imageSize,'1K');assert.equal(body.generationConfig.candidateCount,1);
      assert.equal(body.contents[0].parts[1].inlineData.data,input[0]!.bytes.toString('base64'));
      return Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:'image/png',data:Buffer.from('result').toString('base64')}}]}}],usageMetadata:{totalTokenCount:1130,promptTokenCount:10,candidatesTokenCount:1120}});
    });
    const result=await googlePhotoProvider(settings,'Improve lighting',input);
    assert.equal(result.bytes.toString(),'result');assert.equal(result.usage!.totalTokenCount,1130);assert.equal(calls,1);
    mocked.mock.mockImplementation(async()=>{calls++;return Response.json({error:{message:'private provider details'}},{status:429});});
    await assert.rejects(googlePhotoProvider(settings,'Again',input),{code:'PHOTO_RATE_LIMITED'});assert.equal(calls,2);
    mocked.mock.mockImplementation(async()=>{calls++;throw new Error('private transport details');});
    await assert.rejects(googlePhotoProvider(settings,'Again',input),{code:'PHOTO_RESULT_UNKNOWN'});assert.equal(calls,3);
    mocked.mock.mockImplementation(async()=>Response.json({candidates:[{content:{parts:[{text:'No image'}]}}]}));
    await assert.rejects(googlePhotoProvider(settings,'Again',input),{code:'PHOTO_OUTPUT_INVALID'});
    await assert.rejects(googlePhotoProvider(settings,'Edit',[]),{code:'PHOTO_INPUT_INVALID'});
    await assert.rejects(googlePhotoProvider(settings,'Draw',input,'illustration'),{code:'PHOTO_INPUT_INVALID'});
    mocked.mock.mockImplementation(async(_url,init)=>{
      const parts=JSON.parse(String(init!.body)).contents[0].parts;
      assert.equal(parts.length,1);
      assert.match(parts[0].text,/non-photorealistic.*Draw/);
      return Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:'image/png',data:Buffer.from('illustration').toString('base64')}}]}}]});
    });
    assert.equal((await googlePhotoProvider(settings,'Draw',[],'illustration')).bytes.toString(),'illustration');
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON=JSON.stringify({type:'service_account',client_email:'fixture',private_key:'fixture',token_uri:'https://untrusted.test/token'});
    await assert.rejects(googlePhotoProvider(settings,'Again',input),{code:'PHOTO_AUTH_UNAVAILABLE'});
  } finally { if(previous===undefined) delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;else process.env.GOOGLE_SERVICE_ACCOUNT_JSON=previous; }
});
