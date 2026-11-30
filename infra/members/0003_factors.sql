-- Private member store only. The public catalogue has no identity migrations.
begin;
do $$ begin
  if current_database() !~ '^littora_members(_ci_[a-f0-9]{32})?$'
      or to_regprocedure('members.privacy_account(bytea)') is null then
    raise exception 'Expected a dedicated member database after 0002';
  end if;
end $$;
set local role littora_members_owner;
alter table members.account add column factor_epoch uuid not null default gen_random_uuid(),
  add column factor_notice text check (factor_notice in ('enroll','recover','disable')),
  add column factor_changed_at timestamptz;
create table members.factor (
  account_id uuid primary key references members.account on delete cascade,
  credential_id text collate "C" unique not null check (octet_length(credential_id) between 1 and 2048),
  public_key bytea not null check (octet_length(public_key) between 1 and 4096),
  counter bigint not null check (counter between 0 and 4294967295),
  recovery_digest bytea not null check (octet_length(recovery_digest)=32)
);
create table members.factor_notice_queue (
  event_id uuid primary key default gen_random_uuid(),
  account_id uuid not null references members.account on delete cascade,
  event text not null check(event in ('enroll','recover','disable')),
  occurred_at timestamptz not null default clock_timestamp()
);
create index on members.factor_notice_queue(occurred_at,event_id);

create view members.factor_state as
  select a.id,a.factor_epoch as epoch,a.factor_notice as notice,a.factor_changed_at as changed_at,
    k.credential_id,k.public_key,k.counter from members.account a left join members.factor k on k.account_id=a.id;
create function members.login_factor(i text,s text) returns setof members.factor_state
language sql stable security definer set search_path=pg_catalog,pg_temp as $$
  select f.* from members.factor_state f join members.account a using(id) where a.issuer=i and a.subject=s
$$;
create function members.session_factor(d bytea) returns setof members.factor_state
language sql stable security definer set search_path=pg_catalog,pg_temp as $$
  select f.* from members.factor_state f where f.id=members.privacy_account(d)
$$;
create function members.check_recovery(a uuid,e uuid,d bytea) returns boolean
language sql stable strict security definer set search_path=pg_catalog,pg_temp as $$
  select exists(select from members.account p join members.factor k on k.account_id=p.id
    where p.id=a and p.factor_epoch=e and k.recovery_digest=d)
$$;

-- Both the previous issuer binary and the current one must obey the factor.
alter function members.start_session(text,text,bytea,bytea) rename to issue_session_internal;
revoke execute on function members.issue_session_internal(text,text,bytea,bytea) from littora_session_issuer;
create function members.start_session(p_issuer text,p_subject text,p_digest bytea,p_previous bytea)
returns table(member_id uuid,expires_at timestamptz)
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare account uuid;
begin
  insert into members.account(issuer,subject) values(p_issuer,p_subject)
    on conflict(issuer,subject) do update set subject=excluded.subject returning id into account;
  if exists(select from members.factor where account_id=account) then raise exception 'Second factor required'; end if;
  return query select * from members.issue_session_internal(p_issuer,p_subject,p_digest,p_previous);
end $$;

create function members.factor_login(a uuid,e uuid,k text,old_counter bigint,new_counter bigint,d bytea,p bytea)
returns table(member_id uuid,expires_at timestamptz)
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare person members.account;
begin
  select * into strict person from members.account where id=a and factor_epoch=e for update;
  update members.factor set counter=new_counter where account_id=a and credential_id=k and counter=old_counter
    and (new_counter>old_counter or (old_counter=0 and new_counter=0));
  if not found then raise exception 'Invalid factor'; end if;
  return query select * from members.issue_session_internal(person.issuer,person.subject,d,p);
end $$;

create function members.change_factor(a uuid,e uuid,op text,session_digest bytea,old_recovery bytea,
    k text,pk bytea,n bigint,new_recovery bytea) returns void
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
  perform 1 from members.account where id=a and factor_epoch=e for update;
  if not found then raise exception 'Invalid account generation'; end if;
  if op in ('enroll','disable') and members.privacy_account(session_digest) is distinct from a then
    raise exception 'Recent session required';
  end if;
  if op='enroll' then
    insert into members.factor values(a,k,pk,n,new_recovery);
  elsif op='recover' then
    update members.factor set credential_id=k,public_key=pk,counter=n,recovery_digest=new_recovery
      where account_id=a and recovery_digest=old_recovery and credential_id<>k;
    if not found then raise exception 'Invalid recovery'; end if;
  elsif op='disable' then
    delete from members.factor where account_id=a and credential_id=k and (counter<n or (counter=0 and n=0));
    if not found then raise exception 'Invalid factor'; end if;
  else raise exception 'Invalid change'; end if;
  delete from members.session where account_id=a;
  update members.account set factor_epoch=gen_random_uuid(),factor_notice=op,factor_changed_at=clock_timestamp() where id=a;
  insert into members.factor_notice_queue(account_id,event) values(a,op);
end $$;

-- Include the security notice, never the credential or recovery digest, in personal exports.
alter function members.export_self(bytea) rename to export_without_factor;
revoke execute on function members.export_without_factor(bytea) from littora_member_privacy;
create function members.export_self(p_digest bytea) returns jsonb
language sql stable strict security definer set search_path=pg_catalog,pg_temp as $$
  select members.export_without_factor(p_digest) || jsonb_build_object('secondFactor',
    jsonb_build_object('enabled',f.credential_id is not null,'lastChange',f.notice,'changedAt',f.changed_at,
      'pendingNotifications',coalesce((select jsonb_agg(jsonb_build_object('event',q.event,'date',q.occurred_at)
        order by q.occurred_at,q.event_id) from members.factor_notice_queue q where q.account_id=f.id),'[]'::jsonb)))
  from members.session_factor(p_digest) f
$$;
revoke all on function members.export_self(bytea), members.check_recovery(uuid,uuid,bytea), members.start_session(text,text,bytea,bytea),
  members.login_factor(text,text), members.session_factor(bytea), members.factor_login(uuid,uuid,text,bigint,bigint,bytea,bytea),
  members.change_factor(uuid,uuid,text,bytea,bytea,text,bytea,bigint,bytea) from public;
grant execute on function members.check_recovery(uuid,uuid,bytea), members.start_session(text,text,bytea,bytea), members.login_factor(text,text), members.session_factor(bytea),
  members.factor_login(uuid,uuid,text,bigint,bigint,bytea,bytea), members.change_factor(uuid,uuid,text,bytea,bytea,text,bytea,bigint,bytea)
  to littora_session_issuer;
grant execute on function members.export_self(bytea) to littora_member_privacy;
reset role;
create role littora_factor_notifier nologin;
do $$ begin execute format('grant connect on database %I to littora_factor_notifier',current_database()); end $$;
grant usage on schema members to littora_factor_notifier;
grant select,delete on members.factor_notice_queue to littora_factor_notifier;
commit;
