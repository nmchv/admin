begin;

alter table public.cc_service_access
  add column if not exists role_access_required boolean not null default false;

insert into public.permissions (permission_key, service, name, description)
values
  ('appointment.access', 'appointment', 'Доступ к Appointment', 'Использование сервиса записи на занятия.'),
  ('avatar.access', 'avatar', 'Доступ к Avatar', 'Настройка аватара экосистемы.'),
  ('exam_trainer.access', 'exam_trainer', 'Доступ к Exam Trainer', 'Использование тренажёра подготовки к экзаменам.'),
  ('terra_incognita.access', 'terra_incognita', 'Доступ к Terra Incognita', 'Использование образовательной игры.'),
  ('web_test.access', 'web_test', 'Доступ к тестам', 'Использование сервиса тестов для учеников.'),
  ('web_wiki.access', 'web_wiki', 'Доступ к Wiki', 'Использование базы учебных материалов.')
on conflict (permission_key) do nothing;

insert into public.cc_service_access (service_id, require_grant, role_access_required)
select s.id, false, true
from public.cc_services s
where s.slug in ('appointment', 'avatar', 'exam_trainer', 'forms', 'terra_incognita', 'tutor', 'web_test', 'web_wiki')
on conflict (service_id) do update
set role_access_required = true,
    updated_at = now();

create or replace function public.cc_has_user_permission(p_user uuid, p_key text)
returns boolean
language plpgsql stable security definer
set search_path = public
as $$
declare
  v_permission uuid;
  v_override boolean;
  v_role text;
  v_allowed boolean;
begin
  if p_user is null then
    return false;
  end if;
  if public.cc_is_super_admin(p_user) then
    return exists (select 1 from public.permissions p where p.permission_key = p_key);
  end if;

  select p.id into v_permission
  from public.permissions p
  where p.permission_key = p_key;
  if v_permission is null then
    return false;
  end if;

  select o.is_allowed into v_override
  from public.user_permission_overrides o
  where o.user_id = p_user and o.permission_id = v_permission
    and (o.expires_at is null or o.expires_at > now())
  limit 1;
  if found then
    return v_override;
  end if;

  select ur.role into v_role
  from public.user_roles ur
  where ur.user_id = p_user;
  if v_role is null then
    return false;
  end if;

  select bool_or(rp.is_allowed) into v_allowed
  from public.role_permissions rp
  where rp.role = v_role and rp.permission_id = v_permission;
  return coalesce(v_allowed, false);
end;
$$;

create or replace function public.cc_access_denial(p_user uuid, p_slug text)
returns text
language plpgsql stable security definer
set search_path = public
as $$
declare
  v_service uuid;
  v_require_grant boolean := false;
  v_role_required boolean := false;
  v_has_project_grant boolean := false;
  v_permission_key text := replace(lower(p_slug), '-', '_') || '.access';
begin
  select s.id into v_service
  from public.cc_services s
  where replace(lower(s.slug), '-', '_') = replace(lower(p_slug), '-', '_')
  limit 1;

  if p_user is not null then
    if exists (select 1 from public.cc_admin_users a where a.auth_user_id = p_user)
       or public.cc_is_super_admin(p_user) then
      return null;
    end if;
    if exists (
      select 1 from public.cc_user_blocks b
      where b.user_id = p_user and b.service_id is null
        and (b.expires_at is null or b.expires_at > now())
    ) or exists (
      select 1 from auth.users u
      where u.id = p_user and u.banned_until > now()
    ) then
      return 'blocked_all';
    end if;
    if exists (
      select 1 from public.cc_user_blocks b
      where b.user_id = p_user and b.service_id = v_service
        and (b.expires_at is null or b.expires_at > now())
    ) then
      return 'blocked_service';
    end if;
    if exists (
      select 1 from public.user_project_access upa
      join public.projects pr on pr.id = upa.project_id
      where upa.user_id = p_user and not upa.is_active
        and replace(lower(pr.slug), '-', '_') = replace(lower(p_slug), '-', '_')
    ) then
      return 'access_disabled';
    end if;
  end if;

  select coalesce(a.require_grant, false), coalesce(a.role_access_required, false)
  into v_require_grant, v_role_required
  from public.cc_service_access a
  where a.service_id = v_service;
  v_require_grant := coalesce(v_require_grant, false);
  v_role_required := coalesce(v_role_required, false);

  select exists (
    select 1 from public.user_project_access upa
    join public.projects pr on pr.id = upa.project_id
    where upa.user_id = p_user and upa.is_active
      and (upa.expires_at is null or upa.expires_at > now())
      and replace(lower(pr.slug), '-', '_') = replace(lower(p_slug), '-', '_')
  ) into v_has_project_grant;

  if v_role_required and p_user is not null and exists (
    select 1
    from public.user_permission_overrides o
    join public.permissions p on p.id = o.permission_id
    where o.user_id = p_user and p.permission_key = v_permission_key
      and not o.is_allowed
      and (o.expires_at is null or o.expires_at > now())
  ) then
    return 'access_disabled';
  end if;

  if (v_require_grant or v_role_required)
     and not v_has_project_grant
     and not (v_role_required and public.cc_has_user_permission(p_user, v_permission_key)) then
    return 'no_grant';
  end if;
  return null;
end;
$$;

create or replace function public.cc_my_access(p_slug text)
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare
  v_denial text;
begin
  if auth.uid() is null then
    return jsonb_build_object('allowed', false, 'reason', 'login_required');
  end if;
  v_denial := public.cc_access_denial(auth.uid(), p_slug);
  return jsonb_build_object('allowed', v_denial is null, 'reason', v_denial);
end;
$$;

create or replace function public.cc_maintenance_gate(p_slug text)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select public.cc_is_admin()
      or public.cc_is_super_admin(auth.uid())
      or (not public.cc_service_in_maintenance(p_slug)
          and public.cc_access_denial(auth.uid(), p_slug) is null);
$$;

create or replace function public.cc_has_project_access(p_slug text)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select auth.uid() is not null and (
    public.cc_is_admin()
    or public.cc_is_super_admin(auth.uid())
    or (
      public.cc_access_denial(auth.uid(), p_slug) is null
      and (
        exists (
          select 1 from public.user_project_access upa
          join public.projects pr on pr.id = upa.project_id
          where upa.user_id = auth.uid()
            and replace(lower(pr.slug), '-', '_') = replace(lower(p_slug), '-', '_')
            and upa.is_active
            and (upa.expires_at is null or upa.expires_at > now())
        )
        or (
          exists (
            select 1 from public.cc_service_access a
            join public.cc_services s on s.id = a.service_id
            where a.role_access_required
              and replace(lower(s.slug), '-', '_') = replace(lower(p_slug), '-', '_')
          )
          and public.cc_has_user_permission(
            auth.uid(),
            replace(lower(p_slug), '-', '_') || '.access'
          )
        )
      )
    )
  );
$$;

create or replace function public.cc_can_manage_ecosystem()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select public.cc_is_admin() or public.cc_is_super_admin(auth.uid());
$$;

create or replace function public.cc_connection_status()
returns table (
  service_id uuid, guard_seen_at timestamptz, last_event_at timestamptz,
  last_check_at timestamptz, registered_users bigint, protected_tables bigint,
  require_grant boolean, has_project boolean
)
language plpgsql stable security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  perform public.cc_require_admin();
  return query
  select
    s.id,
    (select (ss.settings ->> 'guard_seen_at')::timestamptz from public.cc_service_settings ss where ss.service_id = s.id),
    (select max(e.created_at) from public.cc_analytics_events e where e.service_id = s.id),
    (select max(h.checked_at) from public.cc_service_health h where h.service_id = s.id),
    (select count(*) from public.cc_service_users u where u.service_id = s.id),
    (select count(distinct p.tablename) from pg_policies p
      where p.schemaname = 'public'
        and p.policyname in ('cc_maintenance_block', 'cc_service_access_gate')
        and position('''' || s.slug || '''' in p.qual) > 0),
    coalesce((select a.require_grant from public.cc_service_access a where a.service_id = s.id), false),
    exists (select 1 from public.projects pr
            where replace(lower(pr.slug), '-', '_') = replace(lower(s.slug), '-', '_'))
  from public.cc_services s;
end;
$$;

revoke all on function public.cc_has_user_permission(uuid, text) from public, anon, authenticated;
revoke all on function public.cc_access_denial(uuid, text) from public, anon, authenticated;
revoke all on function public.cc_can_manage_ecosystem() from public, anon, authenticated;
grant execute on function public.cc_my_access(text) to anon, authenticated;
grant execute on function public.cc_maintenance_gate(text) to anon, authenticated;
grant execute on function public.cc_has_project_access(text) to authenticated;
grant execute on function public.cc_can_manage_ecosystem() to authenticated;
grant execute on function public.cc_connection_status() to authenticated;

do $$
declare
  r record;
  v_slug text;
begin
  for r in
    select c.relname, c.relrowsecurity
    from pg_class c
    where c.relnamespace = 'public'::regnamespace
      and c.relkind = 'r'
      and (c.relname like 'appointment\_%' or c.relname like 'assistant\_%')
  loop
    if not r.relrowsecurity then
      raise exception 'RLS is disabled on public.%; refusing to install service access policy', r.relname;
    end if;

    v_slug := case
      when r.relname like 'appointment\_%' then 'appointment'
      else 'forms'
    end;

    execute format('drop policy if exists cc_service_access_gate on public.%I', r.relname);
    execute format(
      'create policy cc_service_access_gate on public.%I as restrictive for all to anon, authenticated '
      'using ((select public.cc_maintenance_gate(%L))) '
      'with check ((select public.cc_maintenance_gate(%L)))',
      r.relname, v_slug, v_slug
    );
  end loop;
end;
$$;

notify pgrst, 'reload schema';
commit;
