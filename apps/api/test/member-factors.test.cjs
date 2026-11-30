const {test}=require('node:test');
const assert=require('node:assert/strict');
const {MemberFactors,stepCookie,stepTTL}=require('../dist/member-login/member-factors');

test('member factor attempts are browser-bound, consumed once and expire independently of cookies', async t=>{
  const now=Date.now(); let clock=now;
  t.mock.method(Date,'now',()=>clock);
  const issuer={ready:async()=>({query:async()=>({rows:[{id:'test-member',epoch:'first',credential_id:'fixture'}]})})};
  const factors=new MemberFactors(issuer,{origin:'https://littora.example'});
  const primary=async()=>stepCookie+'='+(await factors.afterGoogle({issuer:'https://id.example',subject:'member'})).handle;
  const first=await primary(),second=await primary();
  assert.deepEqual(await factors.screen(first+'; '+second),{mode:'anonymous'});
  assert.deepEqual(await factors.screen(first),{mode:'verify'});
  await assert.rejects(factors.finish(first,{}));
  assert.deepEqual(await factors.screen(first),{mode:'anonymous'});
  assert.deepEqual(await factors.screen(second),{mode:'verify'});
  clock+=stepTTL;
  await assert.rejects(factors.begin(second,'login'));
  assert.deepEqual(await factors.screen(second),{mode:'anonymous'});
});
