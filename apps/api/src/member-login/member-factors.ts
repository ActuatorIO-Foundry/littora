import {Inject, Injectable} from '@nestjs/common';
import {createHash,randomBytes} from 'node:crypto';
import {generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON,type RegistrationResponseJSON} from '@simplewebauthn/server';
import {cookieScope, memberCookie, memberSessionDigest} from '../modules/members/member-session';
import {loginSettings,LoginSettings,SessionIssuer} from './login-settings';

type Member = {id:string;epoch:string;credential_id:string|null;public_key:Buffer|null;counter:string|null;notice:string|null;changed_at:Date|null};
type Action = 'login'|'recover'|'enroll'|'disable';
type Step = {member:Member; expires:number; mode:'google'|'session'; session?:Buffer; action?:Action; challenge?:string; recovery?:Buffer; recoveryTries:number};
const deny = () => new Error('Member verification unavailable');
export const stepCookie='__Host-littora-factor';
export const stepTTL=300_000;
const hash=(s:string)=>createHash('sha256').update(s).digest();
export function stepHandle(header?:string) {
  const all=(header??'').split(';').map(c=>c.trim()).filter(c=>c.startsWith(stepCookie+'='));
  const id=all.length===1?all[0].slice(stepCookie.length+1):'';
  return /^[a-f0-9]{64}$/.test(id)?id:undefined;
}

@Injectable()
export class MemberFactors {
  private readonly pending=new Map<string,Step>();
  constructor(private readonly issuer:SessionIssuer, @Inject(loginSettings) private readonly settings:LoginSettings) {}
  private get rpID(){return new URL(this.settings.origin).hostname;}
  private put(member:Member,mode:Step['mode'],session?:Buffer) {
    for(const [k,v] of this.pending) if(v.expires<=Date.now()) this.pending.delete(k);
    if(this.pending.size>=256) throw deny();
    const id=randomBytes(32).toString('hex');
    this.pending.set(id,{member,mode,session,expires:Date.now()+stepTTL,recoveryTries:0});return id;
  }
  forget(header?:string){const id=stepHandle(header);if(id)this.pending.delete(id);}
  private get(header?:string){
    const id=stepHandle(header),s=id&&this.pending.get(id);
    if(!s || s.expires<=Date.now()){if(id)this.pending.delete(id);return undefined;}
    return {id,s};
  }
  async afterGoogle(identity:{issuer:string;subject:string},header?:string){
    this.forget(header);
    const pool=await this.issuer.ready();
    const {rows:[me]}=await pool.query<Member>('select * from members.login_factor($1,$2)',[identity.issuer,identity.subject]);
    return {handle:me?.credential_id?this.put(me,'google'):null,notice:!!me?.notice};
  }
  private async current(header?:string){
    const proof=memberSessionDigest(header);if(!proof)return;
    const {rows:[me]}=await (await this.issuer.ready()).query<Member>('select * from members.session_factor($1)',[proof]);
    if(me)return {me,proof};
  }
  async screen(header?:string){
    if(this.get(header)?.s.mode==='google') return {mode:'verify'} as const;
    const current=await this.current(header);
    if(!current)return {mode:'anonymous'} as const;
    const {me}=current;
    return {mode:me.credential_id?'enabled':'disabled',notice:me.notice,at:me.changed_at?.toISOString()} as const;
  }
  async begin(header:string|undefined,action:Action,code?:string){
    let tx=this.get(header);
    if(action==='enroll'||action==='disable'){
      if(tx?.s.mode==='google')throw deny();
      const current=await this.current(header);
      if(!current || (action==='enroll')!==!current.me.credential_id)throw deny();
      this.forget(header);
      const id=this.put(current.me,'session',current.proof);tx={id,s:this.pending.get(id)!};
    } else if(!tx || tx.s.mode!=='google' || !['login','recover'].includes(action))throw deny();
    const {s,id}=tx;
    const reg=action==='enroll'||action==='recover';
    if(action==='recover'){
      if(++s.recoveryTries>3){this.pending.delete(id);throw deny();}
      if(typeof code!=='string'||!/^[a-f0-9]{48}$/.test(code))throw deny();
      const {rows:[r]}=await (await this.issuer.ready()).query('select members.check_recovery($1,$2,$3) as ok',[s.member.id,s.member.epoch,hash(code)]);
      if(!r.ok)throw deny();
    }
    const ids=s.member.credential_id?[{id:s.member.credential_id}]:[];
    const options=reg?await generateRegistrationOptions({rpID:this.rpID,rpName:'Littora',userID:Buffer.from(s.member.id),
      userName:s.member.id,attestationType:'none',supportedAlgorithmIDs:[-7,-257],excludeCredentials:ids,
      authenticatorSelection:{residentKey:'preferred',userVerification:'required'}}):
      await generateAuthenticationOptions({rpID:this.rpID,allowCredentials:ids,userVerification:'required'});
    s.action=action;s.challenge=options.challenge;s.recovery=action==='recover'?hash(code!):undefined;
    return {handle:id,options,registration:reg};
  }
  async finish(header:string|undefined,response:RegistrationResponseJSON|AuthenticationResponseJSON){
    const tx=this.get(header);if(!tx)throw deny();
    this.pending.delete(tx.id);
    const {s}=tx,m=s.member,action=s.action;
    if(!action||!s.challenge||!response?.id)throw deny();
    if(s.mode==='session' && !s.session?.equals(memberSessionDigest(header)??Buffer.alloc(0)))throw deny();
    const expected={expectedChallenge:s.challenge,expectedOrigin:this.settings.origin,expectedRPID:this.rpID,requireUserVerification:true};
    const pool=await this.issuer.ready();
    if(action==='enroll'||action==='recover'){
      const check=await verifyRegistrationResponse({...expected,response:response as RegistrationResponseJSON,supportedAlgorithmIDs:[-7,-257]});
      if(!check.verified||!check.registrationInfo.userVerified)throw deny();
      const k=check.registrationInfo.credential,code=randomBytes(24).toString('hex');
      await pool.query('select members.change_factor($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [m.id,m.epoch,action,s.session,s.recovery,k.id,Buffer.from(k.publicKey),k.counter,hash(code)]);
      return {action,code} as const;
    }
    if(!m.public_key||response.id!==m.credential_id)throw deny();
    const check=await verifyAuthenticationResponse({...expected,response:response as AuthenticationResponseJSON,
      credential:{id:m.credential_id,publicKey:new Uint8Array(m.public_key),counter:Number(m.counter)}});
    if(!check.verified||!check.authenticationInfo.userVerified)throw deny();
    const n=check.authenticationInfo.newCounter;
    if(action==='disable'){
      await pool.query('select members.change_factor($1,$2,$3,$4,null,$5,null,$6,null)',[m.id,m.epoch,action,s.session,m.credential_id,n]);
      return {action} as const;
    }
    const value=randomBytes(32).toString('hex');
    const {rows:[r]}=await pool.query('select * from members.factor_login($1,$2,$3,$4,$5,$6,$7)',
      [m.id,m.epoch,m.credential_id,m.counter,n,hash(value),memberSessionDigest(header)]);
    return {action,session:{name:memberCookie,value,options:{...cookieScope,expires:r.expires_at as Date}}} as const;
  }
}
