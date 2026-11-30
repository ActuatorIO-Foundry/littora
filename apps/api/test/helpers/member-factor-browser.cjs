const assert=require('node:assert/strict');

// Two independent virtual authenticators; the Google exchange stays on the isolated fixture.
async function checkMemberFactor({page,ctx,origin,session,memberCookie,onProtected}){
  const security=origin+'/connexion/google/securite';
  const cdp=await ctx.newCDPSession(page);await cdp.send('WebAuthn.enable');
  const key=async()=>(await cdp.send('WebAuthn.addVirtualAuthenticator',{options:{protocol:'ctap2',transport:'internal',
    hasResidentKey:true,hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true}})).authenticatorId;
  const google=async()=>{
    await page.goto(origin+'/connexion/google');
    await page.getByRole('button',{name:'Continuer avec Google'}).click();
    await page.getByRole('link',{name:'Autoriser le test'}).click();
  };
  const press=async name=>{
    const [done]=await Promise.all([page.waitForResponse(r=>r.url()===security+'/confirmer'),
      page.getByRole('button',{name,exact:true}).click()]);
    assert.equal(done.status(),200);
  };
  const cookie=async()=>(await ctx.cookies(origin)).find(c=>c.name===memberCookie)?.value;
  const status=async secret=>(await fetch(session,{headers:secret?{cookie:memberCookie+'='+secret}:{}})).status;
  const challenge=async()=>{await google();await page.getByRole('button',{name:'Confirmer avec ma passkey'}).waitFor()};
  const unlock=async()=>{await press('Confirmer avec ma passkey');await page.getByRole('button',{name:'Désactiver avec ma passkey'}).waitFor();};
  const reserve=async()=>{await page.locator('#reserve').waitFor();const c=(await page.locator('#recovery-code').innerText()).replaceAll('-','');assert.ok(/^[0-9a-f]{48}$/.test(c));return c};

  const originalKey=await key();
  await google();await page.waitForURL(origin+'/');const unprotected=await cookie();
  await page.goto(security);await press('Activer avec une passkey');const oldCode=await reserve();
  assert.equal(await status(unprotected),401);
  await onProtected();
  await challenge();assert.equal(await status(await cookie()),401);
  await unlock();const protectedSession=await cookie();assert.equal(await status(protectedSession),200);
  await cdp.send('WebAuthn.removeVirtualAuthenticator',{authenticatorId:originalKey});
  await ctx.clearCookies();await challenge();await key();
  await page.getByText('Ma passkey n’est plus disponible',{exact:true}).click();
  const recovery=page.getByRole('button',{name:'Enregistrer une passkey de remplacement'});
  await page.getByLabel('Code de secours personnel').fill(oldCode);
  await press('Enregistrer une passkey de remplacement');
  const replacement=await reserve();assert.ok(replacement!==oldCode);
  assert.equal(await status(protectedSession),401);
  await challenge();await page.getByText('Ma passkey n’est plus disponible',{exact:true}).click();
  await page.getByLabel('Code de secours personnel').fill(oldCode);
  const [refused]=await Promise.all([page.waitForResponse(r=>r.url()===security+'/options'),recovery.click()]);
  assert.equal(refused.status(),403);assert.equal(await status(await cookie()),401);
  await unlock();
  await page.getByText(/Dernier changement de sécurité : Passkey remplacée/).waitFor();
  const renewed=await cookie();
  await press('Désactiver avec ma passkey');assert.equal(await status(renewed),401);
  await google();await page.getByRole('button',{name:'Activer avec une passkey'}).waitFor();
  assert.equal(await status(await cookie()),200);
}
module.exports={checkMemberFactor};
