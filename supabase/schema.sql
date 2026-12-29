-- Install once on a fresh TVS namespace as the Supabase database administrator.
-- Deliberately fail on a name collision in a shared project.
begin;
create schema kk_internal;
revoke all on schema kk_internal from public, anon, authenticated, service_role;

create table public.kk_members (
  workspace_id uuid not null,
  user_id uuid not null references auth.users(id),
  role text not null check (role in ('he_thong','hoa_mau','laf','lvf','dinh_muc','thu_mua','viewer')),
  primary key (user_id, workspace_id)
);

create table public.kk_periods (
  workspace_id uuid not null,
  period_id text not null check (btrim(period_id) <> ''),
  active boolean not null default true,
  locked boolean not null default false,
  revision bigint not null default 0,
  primary key (workspace_id, period_id),
  check (active or locked)
);
create unique index kk_current_period on public.kk_periods (workspace_id) where active;

create table public.kk_audit (
  workspace_id uuid not null,
  period_id text not null,
  revision bigint not null,
  actor uuid not null,
  occurred_at timestamptz not null default clock_timestamp(),
  action text not null check (action in ('save','migrate','lock','unlock')),
  reason text,
  affected jsonb not null,
  snapshot jsonb,
  primary key (workspace_id, period_id, revision),
  foreign key (workspace_id, period_id) references public.kk_periods,
  check ((action = 'lock') = (snapshot is not null))
);

create function kk_internal.entities() returns text[]
language sql immutable set search_path = '' as $$
  select array['material','bom','order','inventory','norm','production_order',
               'product_mapping','chemical_norm','import_meta','workshop_count','material_issue'];
$$;

-- All browser access is read-only outside kk_apply. The membership policy is
-- self-only, so the other policies can query it without recursion or a definer.
do $$
declare
  kind text;
  tbl text;
begin
  foreach kind in array kk_internal.entities() loop
    execute format($ddl$
      create table public.%I (
        workspace_id uuid not null,
        period_id text not null,
        row_uid text not null check (btrim(row_uid) <> ''),
        id uuid not null default gen_random_uuid() unique,
        created_at timestamptz not null default clock_timestamp(),
        updated_by uuid not null,
        updated_at timestamptz not null default clock_timestamp(),
        version integer not null default 1 check (version > 0),
        active boolean not null default true,
        payload jsonb not null check (jsonb_typeof(payload) = 'object' and payload <> '{}'),
        primary key (workspace_id, period_id, row_uid),
        foreign key (workspace_id, period_id) references public.kk_periods
      )
    $ddl$, 'kk_' || kind);
  end loop;

  foreach kind in array kk_internal.entities() || array['members','periods','audit'] loop
    tbl := 'kk_' || kind;
    execute format('alter table public.%I enable row level security', tbl);
    execute format('alter table public.%I force row level security', tbl);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', tbl);
    execute format('grant select on public.%I to authenticated', tbl);
    if kind = 'members' then
      create policy kk_self on public.kk_members for select to authenticated
        using (user_id = (select auth.uid()));
    else
      execute format('create policy kk_member on public.%I for select to authenticated
        using (workspace_id in (select m.workspace_id from public.kk_members m
                                where m.user_id = (select auth.uid())))', tbl);
    end if;
  end loop;
end $$;

-- Called with both the stored and proposed row. No business role may move
-- rows, retire them, or write global metadata on behalf of another warehouse.
create function kk_internal.allowed(
  member_role text, kind text, uid text, previous jsonb, proposed jsonb
) returns boolean language plpgsql immutable set search_path = '' as $$
declare
  warehouse text;
begin
  if proposed is null or jsonb_typeof(proposed) <> 'object' or proposed = '{}' then
    return false;
  end if;
  if kind = 'workshop_count' and (
    proposed->>'row_uid' is distinct from uid
    or nullif(btrim(proposed->>'materialCode'), '') is null
    or nullif(btrim(proposed->>'unit'), '') is null
    or jsonb_typeof(proposed->'quantity') is distinct from 'number'
    or (proposed->>'quantity')::numeric < 0
    or coalesce(proposed->>'warehouseId','') not in ('LAF','LVF','HOA_MAU_LAF','HOA_MAU_LVF')
  ) then
    return false;
  end if;
  if member_role = 'he_thong' then return true; end if;
  if member_role = 'dinh_muc' then
    return kind = 'bom' and previous is not null
      and proposed - 'rate' = previous - 'rate'
      and jsonb_typeof(proposed->'rate') = 'number' and (proposed->>'rate')::numeric > 0;
  end if;
  if member_role = 'thu_mua' then
    return kind = 'material' and proposed ? 'catalogNo' and proposed ? 'materialCode'
      and proposed->>'catalogNo' = uid;
  end if;
  if kind not in ('workshop_count','inventory') then return false; end if;
  warehouse := case when kind = 'inventory' then 'plant' else 'warehouseId' end;
  if kind = 'inventory' and uid is distinct from (proposed->>'plant') || '|' || (proposed->>'catalogNo') then
    return false;
  end if;
  if previous is not null and previous->>warehouse is distinct from proposed->>warehouse then
    return false;
  end if;
  return split_part(uid, '|', 1) = proposed->>warehouse and case member_role
    when 'laf' then proposed->>warehouse = 'LAF'
    when 'lvf' then proposed->>warehouse = 'LVF'
    when 'hoa_mau' then proposed->>warehouse in ('HOA_MAU','HOA_MAU_LAF','HOA_MAU_LVF')
    else false end;
end $$;

-- A group has one entry per row. version 0 means insert only. A missing
-- expected version, a policy mismatch or a stale row aborts the entire call.
create function kk_internal.write_group(
  ws uuid, period text, actor uuid, member_role text, kind text, changes jsonb, migrating boolean
) returns integer language plpgsql set search_path = '' as $$
declare
  inserted integer;
  updated integer;
  tbl text := 'kk_' || kind;
begin
  if not (kind = any(kk_internal.entities())) or jsonb_array_length(changes) = 0 then
    raise exception 'Invalid entity or empty batch';
  end if;
  if exists (select 1 from jsonb_array_elements(changes) r
             group by r->>'row_uid' having count(*) > 1) then
    raise exception 'Duplicate row_uid in %', kind;
  end if;
  execute format($sql$
    insert into public.%I (workspace_id, period_id, updated_by, row_uid, payload)
    select $1, $2, $3, c.row_uid, c.payload
    from jsonb_to_recordset($6) c(row_uid text, payload jsonb, version integer, retire boolean)
    where c.version = 0 and not coalesce(c.retire, false)
      and kk_internal.allowed($4, $5, c.row_uid, null, c.payload)
  $sql$, tbl) using ws, period, actor, member_role, kind, changes;
  get diagnostics inserted = row_count;

  updated := 0;
  if not migrating then
    execute format($sql$
      update public.%I t set
        payload = c.payload, version = t.version + 1, updated_by = $3,
        updated_at = clock_timestamp(), active = not coalesce(c.retire, false)
      from jsonb_to_recordset($6) c(row_uid text, payload jsonb, version integer, retire boolean)
      where t.workspace_id = $1 and t.period_id = $2 and t.row_uid = c.row_uid
        and t.version = c.version
        and kk_internal.allowed($4, $5, c.row_uid, t.payload, c.payload)
        and (t.active or $4 = 'he_thong')
        and (not coalesce(c.retire, false) or
          ($4 = 'he_thong' and c.payload = t.payload and exists (
            select 1 from jsonb_array_elements($6) r where not coalesce((r->>'retire')::boolean, false)
          )))
    $sql$, tbl) using ws, period, actor, member_role, kind, changes;
    get diagnostics updated = row_count;
  end if;
  if inserted + updated <> jsonb_array_length(changes) then
    raise exception 'Permission denied, invalid payload or version conflict: %', kind;
  end if;
  return inserted + updated;
end $$;

create function public.kk_apply(
  p_workspace uuid, p_period text, p_revision bigint, p_action text,
  p_changes jsonb default '{}', p_reason text default null
) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  member_role text;
  current_period public.kk_periods%rowtype;
  kind text;
  items jsonb;
  total integer;
  affected jsonb := '{}';
  frozen jsonb;
begin
  select role into member_role from public.kk_members
    where workspace_id = p_workspace and user_id = actor for share;
  if member_role is null or member_role = 'viewer'
     or (p_action <> 'save' and member_role <> 'he_thong') then
    raise exception 'Permission denied' using errcode = '42501';
  end if;

  -- Every write, migration and lock takes this same row lock first. Check
  -- the current state AFTER waiting, including on unlock/relock (ABA).
  select * into current_period from public.kk_periods
    where workspace_id = p_workspace and period_id = p_period and active for update;
  if not found or current_period.revision is distinct from p_revision then
    raise exception 'Kỳ hoặc phiên bản đã thay đổi. Hãy tải lại.';
  end if;
  if current_period.locked and p_action <> 'unlock' then
    raise exception 'Kỳ đã khóa';
  end if;

  if p_action in ('save','migrate') then
    if p_action = 'migrate' and p_revision <> 0 then
      raise exception 'Đích đã có thay đổi. Chỉ đối soát.';
    end if;
    if jsonb_typeof(p_changes) is distinct from 'object' or p_changes = '{}' then
      raise exception 'Empty changes';
    end if;
    for kind, items in select * from jsonb_each(p_changes) loop
      total := kk_internal.write_group(p_workspace, p_period, actor, member_role,
                                       kind, items, p_action = 'migrate');
      affected := affected || jsonb_build_object(kind, total);
    end loop;
  elsif p_action in ('lock','unlock') then
    if p_changes is distinct from '{}'::jsonb or nullif(btrim(p_reason),'') is null then
      raise exception 'Cần ghi lý do khóa hoặc mở kỳ';
    end if;
    if p_action = 'unlock' and not current_period.locked then
      raise exception 'Kỳ đang mở';
    end if;
    if p_action = 'lock' then
      frozen := '{}';
      foreach kind in array kk_internal.entities() loop
        execute format('select coalesce(jsonb_agg(t order by t.row_uid), ''[]'')
          from public.%I t where workspace_id = $1 and period_id = $2 and active',
          'kk_' || kind) into items using p_workspace, p_period;
        frozen := frozen || jsonb_build_object(kind, items);
        affected := affected || jsonb_build_object(kind, jsonb_array_length(items));
      end loop;
      if frozen->'workshop_count' = '[]' then raise exception 'Kỳ chưa có số đếm'; end if;
    end if;
  else
    raise exception 'Invalid action';
  end if;

  update public.kk_periods set revision = revision + 1, locked = (p_action = 'lock')
    where workspace_id = p_workspace and period_id = p_period;
  insert into public.kk_audit(workspace_id, period_id, revision, actor, action, reason, affected, snapshot)
    values (p_workspace, p_period, p_revision + 1, actor, p_action, p_reason, affected, frozen);
  return p_revision + 1;
end $$;

revoke all on all functions in schema kk_internal from public, anon, authenticated, service_role;
revoke all on function public.kk_apply(uuid,text,bigint,text,jsonb,text) from public, anon, authenticated, service_role;
grant execute on function public.kk_apply(uuid,text,bigint,text,jsonb,text) to authenticated;
commit;
