'use strict';
const {Pool}=require('pg');

// Private, separately provisioned relay. No recipient, URL, token or text is accepted from the member.
async function deliverOne(pool,send){
  const c=await pool.connect();
  try{
    await c.query('begin');
    const {rows:[role]}=await c.query(`select pg_has_role(current_user,'littora_factor_notifier','MEMBER')
      and not rolsuper and not rolcreaterole and not rolcreatedb and not rolreplication and not rolbypassrls
      and not exists(select from unnest(array['littora_session_reader','littora_session_issuer',
      'littora_members_owner','littora_member_privacy']) name where pg_has_role(current_user,name,'MEMBER'))
      and not has_table_privilege(current_user,'members.account','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      and not has_table_privilege(current_user,'members.factor','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') as ok
      from pg_roles where rolname=current_user`);
    if(!role?.ok)throw Error('Unexpected notifier privileges');
    // One transaction per notice. A crash after relay acceptance can redeliver the same idempotency key.
    await c.query("select pg_advisory_xact_lock(179091,26)");
    const {rows:[event]}=await c.query('select event_id,account_id,event,occurred_at from members.factor_notice_queue order by occurred_at,event_id limit 1');
    if(event){
      await send({id:event.event_id,memberId:event.account_id,change:event.event,at:event.occurred_at.toISOString()});
      await c.query('delete from members.factor_notice_queue where event_id=$1',[event.event_id]);
    }
    await c.query('commit');return !!event;
  }catch(error){await c.query('rollback');throw error;}finally{c.release();}
}

function relay(url,token,transport=fetch){
  const dest=new URL(url);
  if(dest.protocol!=='https:'||dest.username||dest.password||dest.search||dest.hash||!token||/[\r\n]/.test(token))throw Error('Invalid relay');
  return async event=>{
    const response=await transport(dest,{method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),
      headers:{authorization:'Bearer '+token,'content-type':'application/json','idempotency-key':event.id},
      body:JSON.stringify(event)});
    await response.body?.cancel();
    if(response.status!==204)throw Error('Delivery not acknowledged');
  };
}
async function main(){
  const env=process.env,dsn=new URL(env.MEMBER_NOTICE_DATABASE_URL);
  if(!['postgres:','postgresql:'].includes(dsn.protocol)||!/^\/littora_members$/.test(dsn.pathname))throw Error('Invalid notifier database');
  const send=relay(env.MEMBER_NOTICE_URL,env.MEMBER_NOTICE_TOKEN);
  const pool=new Pool({connectionString:dsn.href,max:1,connectionTimeoutMillis:2500,statement_timeout:5000});
  pool.on('error',()=>console.error('member_notifier_unavailable'));
  try{for(let i=0;i<50 && await deliverOne(pool,send);i++){/* bounded scheduled batch */}}
  finally{await pool.end();}
}
if(require.main===module)main().catch(()=>{console.error('member_notice_delivery_failed');process.exitCode=1;});
module.exports={deliverOne,relay};
