import {Controller,Get,Inject,Post,Req,Res} from '@nestjs/common';
import {randomBytes} from 'node:crypto';
import type {Request,Response} from 'express';
import type {AuthenticationResponseJSON,RegistrationResponseJSON} from '@simplewebauthn/server';
import {loginSettings,LoginSettings} from './login-settings';
import {loginPage,sameOriginPost} from './login-page';
import {MemberFactors,stepCookie,stepTTL} from './member-factors';
import {cookieScope,memberCookie} from '../modules/members/member-session';

export const securityPath='/connexion/google/securite';
const client=`
const status=document.querySelector('[role=status]');
const buttons=[...document.querySelectorAll('button[data-action]')];
const post=async(path,body)=>{const r=await fetch('/connexion/google/securite/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!r.ok)throw Error();return r.json()};
for(const b of buttons)b.onclick=async()=>{
  buttons.forEach(x=>x.disabled=true);status.textContent='';
  try{
    const action=b.dataset.action, input=document.querySelector('#secours');
    const {options,registration}=await post('options',{action,...(action==='recover'?{code:input.value.trim().replace(/[ -]/g,'')}:{})});
    if(input)input.value='';
    const key=registration?await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(options)}):
      await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(options)});
    const result=await post('confirmer',key.toJSON());
    if(action==='login'){location.replace('/connexion/google/securite');return}
    document.querySelector('#actions').hidden=true;
    if(result.code){
      document.querySelector('#recovery-code').textContent=result.code.match(/.{4}/g).join('-');
      document.querySelector('#reserve').hidden=false;
    }
    status.textContent=action==='recover'?'Passkey remplacée. Toutes les sessions précédentes sont fermées.':
      action==='enroll'?'Double authentification activée. Reconnectez-vous avec votre passkey.':'Double authentification désactivée. Vos sessions sont fermées.';
  }catch{status.textContent='Vérification non terminée. Recommencez depuis la connexion Google si nécessaire.'}
  finally{buttons.forEach(x=>x.disabled=false)}
};
window.addEventListener('pagehide',()=>{document.querySelector('#recovery-code').textContent='';document.querySelector('#reserve').hidden=true});
`;
const button=(action:string,label:string)=>'<button type="button" data-action="'+action+'">'+label+'</button>';
async function input(req:Request){
  let size=0;const chunks:Buffer[]=[];
  for await(const part of req){size+=part.length;if(size>32768)throw Error();chunks.push(part);}
  const obj=JSON.parse(Buffer.concat(chunks).toString());
  if(!obj||typeof obj!=='object'||Array.isArray(obj))throw Error();
  return obj;
}
@Controller(securityPath)
export class MemberFactorController{
  constructor(private readonly factors:MemberFactors,@Inject(loginSettings)private readonly settings:LoginSettings){}

  @Get()
  async page(@Req() req:Request,@Res() res:Response){
    const state=await this.factors.screen(req.headers.cookie);
    const nonce=randomBytes(18).toString('base64');
    res.set({'Referrer-Policy':'same-origin','Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"});
    const verify=state.mode==='verify';
    const notices:Record<string,string>={enroll:'Double authentification activée',recover:'Passkey remplacée avec le code de secours',disable:'Double authentification désactivée'};
    const notice='notice' in state&&state.notice&&state.at ? '<p>Dernier changement de sécurité : '+notices[state.notice]+' · '+state.at+'</p>':'';
    const actions=verify ? button('login','Confirmer avec ma passkey')+
      '<details><summary>Ma passkey n’est plus disponible</summary><label for="secours">Code de secours personnel</label><input id="secours" type="password" maxlength="64" autocomplete="off" spellcheck="false">'+
      button('recover','Enregistrer une passkey de remplacement')+'</details>' :
      state.mode==='enabled'?button('disable','Désactiver avec ma passkey'):
      state.mode==='disabled'?button('enroll','Activer avec une passkey'):'<p>Connectez-vous de nouveau pour gérer la double authentification.</p>';
    return res.send(loginPage('<h2>Double authentification</h2>'+notice+'<div id="actions">'+actions+'</div><p role="status"></p>'+
      '<section id="reserve" hidden><h3>Votre code de secours</h3><p>Conservez-le hors de cet appareil. Il ne sera plus affiché. Il faudra aussi votre compte Google pour remplacer la passkey.</p><code id="recovery-code"></code></section>'+
      '<p><a href="/connexion/google">Connexion Google</a> · <a href="/">Retour à Littora</a></p><script nonce="'+nonce+'">'+client+'</script>'));
  }
  private allowed(req:Request){return sameOriginPost(req,this.settings.origin)&&!req.originalUrl.includes('?')&&req.is('application/json');}
  @Post('options')
  async options(@Req() req:Request,@Res() res:Response){
    if(!this.allowed(req))return res.sendStatus(403);
    try{
      const data=await input(req);
      if(!['login','enroll','disable','recover'].includes(data.action))return res.sendStatus(400);
      const step=await this.factors.begin(req.headers.cookie,data.action,data.code);
      res.cookie(stepCookie,step.handle,{...cookieScope,maxAge:stepTTL});
      return res.status(200).json({options:step.options,registration:step.registration});
    }catch{return res.sendStatus(403);}
  }
  @Post('confirmer')
  async finish(@Req() req:Request,@Res() res:Response){
    if(!this.allowed(req))return res.sendStatus(403);
    try{
      const data=await input(req);
      const result=await this.factors.finish(req.headers.cookie,data as RegistrationResponseJSON|AuthenticationResponseJSON);
      res.clearCookie(stepCookie,cookieScope);
      if(result.session)res.cookie(result.session.name,result.session.value,result.session.options);
      else res.clearCookie(memberCookie,cookieScope);
      return res.status(200).json(result.code?{code:result.code}:{ok:true});
    }catch{return res.sendStatus(403);}
  }
}
