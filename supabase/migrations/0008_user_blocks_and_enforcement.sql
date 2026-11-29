-- =====================================================================
-- nmchv Control Center — миграция 0008
-- Блокировка пользователей, режим «только по приглашению», статус подключений.
--
-- Требует 0001–0007. Повторный запуск безопасен.
--
-- Кто получает отказ (панельные администраторы и суперадминистратор — никогда):
--   1. заблокирован целиком;
--   2. заблокирован на этом сервисе;
--   3. его доступ к сервису выключен (user_project_access.is_active = false);
--   4. сервис в режиме «только по приглашению», а действующего доступа нет.
--
-- Где отказ действует на сервере: таблицы с политикой cc_maintenance_block
-- (она вызывает cc_maintenance_gate, переопределённую ниже). RPC с SECURITY DEFINER
-- и таблицы других Supabase-проектов этим НЕ закрываются.
-- Блокировка целиком дополнительно запрещает вход в Supabase Auth.
-- =====================================================================

-- ---------- таблицы ----------
create table if not exists public.cc_user_blocks (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  service_id uuid references public.cc_services (id) on delete cascade, -- null = все сервисы
  reason     text check (reason is null or char_length(reason) <= 300),
  expires_at timestamptz,
  created_by uuid references public.cc_admin_users (id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index if not exists cc_user_blocks_one_global
  on public.cc_user_blocks (user_id) where service_id is null;
create unique index if not exists cc_user_blocks_one_per_service
  on public.cc_user_blocks (user_id, service_id) where service_id is not null;

create table if not exists public.cc_service_access (
  service_id    uuid primary key references public.cc_services (id) on delete cascade,
  require_grant boolean not null default false,
  updated_at    timestamptz not null default now()
);

alter table public.cc_user_blocks    enable row level security;
alter table public.cc_service_access enable row level security;
drop policy if exists cc_user_blocks_admin_read on public.cc_user_blocks;
create policy cc_user_blocks_admin_read on public.cc_user_blocks
  for select to authenticated using (public.cc_is_admin());
drop policy if exists cc_service_access_admin_read on public.cc_service_access;
create policy cc_service_access_admin_read on public.cc_service_access
  for select to authenticated using (public.cc_is_admin());
revoke all on public.cc_user_blocks, public.cc_service_access from anon;
revoke insert, update, delete, truncate on public.cc_user_blocks, public.cc_service_access from authenticated;

-- ---------- решение о доступе ----------
-- null — доступ есть, иначе код причины.
create or replace function public.cc_access_denial(p_user uuid, p_slug text)
returns text
language plpgsql stable security definer
set search_path = public
as $$
declare
  v_service uuid;
  v_require boolean;
begin
  select s.id into v_service from public.cc_services s where s.slug = p_slug;

  if p_user is not null then
    if exists (select 1 from public.cc_admin_users a where a.auth_user_id = p_user)
       or public.cc_is_super_admin(p_user) then
      return null;
    end if;
    if exists (select 1 from public.cc_user_blocks b
               where b.user_id = p_user and b.service_id is null
                 and (b.expires_at is null or b.expires_at > now()))
       or exists (select 1 from auth.users u where u.id = p_user and u.banned_until > now()) then
      return 'blocked_all';
    end if;
    if exists (select 1 from public.cc_user_blocks b
               where b.user_id = p_user and b.service_id = v_service
                 and (b.expires_at is null or b.expires_at > now())) then
      return 'blocked_service';
    end if;
    if exists (select 1 from public.user_project_access upa
               join public.projects pr on pr.id = upa.project_id
               where upa.user_id = p_user and not upa.is_active
                 and replace(lower(pr.slug), '-', '_') = replace(lower(p_slug), '-', '_')) then
      return 'access_disabled';
    end if;
  end if;

  select a.require_grant into v_require from public.cc_service_access a where a.service_id = v_service;
  if coalesce(v_require, false) and not exists (
       select 1 from public.user_project_access upa
       join public.projects pr on pr.id = upa.project_id
       where upa.user_id = p_user and upa.is_active
         and (upa.expires_at is null or upa.expires_at > now())
         and replace(lower(pr.slug), '-', '_') = replace(lower(p_slug), '-', '_')) then
    return 'no_grant';
  end if;
  return null;
end $$;

-- Для сайтов: решение по текущему пользователю.
create or replace function public.cc_my_access(p_slug text)
returns jsonb
language plpgsql stable security definer
set search_path = public
as $$
declare v_denial text;
begin
  if auth.uid() is null then
    return jsonb_build_object('allowed', true, 'reason', null);
  end if;
  v_denial := public.cc_access_denial(auth.uid(), p_slug);
  return jsonb_build_object('allowed', v_denial is null, 'reason', v_denial);
end $$;

-- Политики cc_maintenance_block уже вызывают эту функцию — теперь она учитывает и блокировки.
create or replace function public.cc_maintenance_gate(p_slug text)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select exists (select 1 from public.cc_admin_users a where a.auth_user_id = auth.uid())
      or (not public.cc_service_in_maintenance(p_slug)
          and public.cc_access_denial(auth.uid(), p_slug) is null);
$$;

-- Единая проверка доступа из 0007 тоже должна учитывать блокировки.
create or replace function public.cc_has_project_access(p_slug text)
returns boolean
language sql stable security definer
set search_path = public
as $$
  select auth.uid() is not null and (
    public.cc_is_super_admin(auth.uid())
    or (public.cc_access_denial(auth.uid(), p_slug) is null and exists (
      select 1 from public.user_project_access upa
      join public.projects pr on pr.id = upa.project_id
      where upa.user_id = auth.uid() and pr.slug = p_slug
        and upa.is_active and (upa.expires_at is null or upa.expires_at > now())
    ))
  );
$$;

-- ---------- действия администратора ----------
-- p_service = null — все сервисы (плюс запрет входа и завершение сессий).
create or replace function public.cc_set_user_block(
  p_user    uuid,
  p_service uuid,
  p_blocked boolean,
  p_reason  text        default null,
  p_expires timestamptz default null
)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_admin  uuid := public.cc_require_admin();
  v_slug   text;
  v_reason text := nullif(trim(p_reason), '');
begin
  perform public.cc_assert_not_super(p_user);
  if exists (select 1 from public.cc_admin_users a where a.auth_user_id = p_user) then
    raise exception 'Администратора панели заблокировать нельзя: сначала отзовите права администратора' using errcode = 'P0001';
  end if;
  if p_service is not null then
    select s.slug into v_slug from public.cc_services s where s.id = p_service;
    if v_slug is null then
      raise exception 'Сервис не найден' using errcode = 'P0002';
    end if;
  end if;
  if p_blocked and p_expires is not null and p_expires <= now() then
    raise exception 'Срок действия должен быть в будущем' using errcode = '22023';
  end if;

  delete from public.cc_user_blocks b
  where b.user_id = p_user and b.service_id is not distinct from p_service;

  if p_blocked then
    insert into public.cc_user_blocks (user_id, service_id, reason, expires_at, created_by)
    values (p_user, p_service, v_reason, p_expires, v_admin);
  end if;

  if p_service is null then
    update auth.users
    set banned_until = case when p_blocked then coalesce(p_expires, now() + interval '100 years') end
    where id = p_user;
    if p_blocked then
      delete from auth.sessions where user_id = p_user; -- refresh-токены удаляются каскадом
    end if;
  end if;

  insert into public.cc_system_logs (category, service_id, message, metadata)
  values ('security', p_service,
          case when p_blocked then 'Пользователь заблокирован' else 'Пользователь разблокирован' end
            || case when p_service is null then ' (все сервисы)' else format(' (%s)', v_slug) end,
          jsonb_build_object('admin_id', v_admin, 'user_id', p_user));
  insert into public.cc_admin_activity (admin_id, action, target_service_id, details)
  values (v_admin, case when p_blocked then 'access.block' else 'access.unblock' end, p_service,
          jsonb_build_object('user_id', p_user, 'service', v_slug, 'reason', v_reason, 'expires_at', p_expires));
end $$;

create or replace function public.cc_user_blocks_list(p_user uuid)
returns table (service_id uuid, reason text, expires_at timestamptz, created_at timestamptz)
language plpgsql stable security definer
set search_path = public
as $$
#variable_conflict use_column
begin
  perform public.cc_require_admin();
  return query
  select b.service_id, b.reason, b.expires_at, b.created_at
  from public.cc_user_blocks b
  where b.user_id = p_user and (b.expires_at is null or b.expires_at > now())
  union all
  -- бан, выставленный напрямую в Supabase, тоже виден (и снимается из панели)
  select null::uuid, 'Заблокирован в Supabase Auth'::text, u.banned_until, null::timestamptz
  from auth.users u
  where u.id = p_user and u.banned_until > now()
    and not exists (select 1 from public.cc_user_blocks b where b.user_id = p_user and b.service_id is null
                    and (b.expires_at is null or b.expires_at > now()));
end $$;

-- Режим «только по приглашению». Касается всех пользователей сервиса — только owner.
create or replace function public.cc_set_service_access_mode(p_service uuid, p_require_grant boolean)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_admin uuid := public.cc_require_owner();
  v_slug  text;
begin
  select s.slug into v_slug from public.cc_services s where s.id = p_service;
  if v_slug is null then
    raise exception 'Сервис не найден' using errcode = 'P0002';
  end if;
  if p_require_grant and not exists (
       select 1 from public.projects pr
       where replace(lower(pr.slug), '-', '_') = replace(lower(v_slug), '-', '_')) then
    raise exception 'В таблице projects нет проекта «%»: выдать доступ будет некому. Сначала добавьте проект.', v_slug
      using errcode = 'P0001';
  end if;

  insert into public.cc_service_access (service_id, require_grant) values (p_service, p_require_grant)
  on conflict (service_id) do update set require_grant = excluded.require_grant, updated_at = now();

  insert into public.cc_admin_activity (admin_id, action, target_service_id, details)
  values (v_admin, 'access.mode', p_service, jsonb_build_object('require_grant', p_require_grant));
end $$;

-- ---------- что реально подключено ----------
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
    (select count(*) from pg_policies p
      where p.schemaname = 'public' and p.policyname = 'cc_maintenance_block'
        and position('''' || s.slug || '''' in p.qual) > 0),
    coalesce((select a.require_grant from public.cc_service_access a where a.service_id = s.id), false),
    exists (select 1 from public.projects pr
            where replace(lower(pr.slug), '-', '_') = replace(lower(s.slug), '-', '_'))
  from public.cc_services s;
end $$;

-- ---------- поставить политики на таблицы, появившиеся после 0006 ----------
do $$
declare
  r record;
  v_slug text;
begin
  for r in
    select c.relname, c.relrowsecurity
    from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r'
      and (c.relname in ('attempts', 'attempt_tasks', 'attempt_answers', 'task_progress', 'task_answer_keys', 'exam_scoring_rules')
           or c.relname like 'tutor\_%' or c.relname like 'geotrainer\_%' or c.relname like 'forms\_%')
  loop
    v_slug := case
      when r.relname like 'tutor\_%'      then 'tutor'
      when r.relname like 'geotrainer\_%' then 'geotrainer'
      when r.relname like 'forms\_%'      then 'forms'
      else 'exam_trainer' end;
    if not r.relrowsecurity then
      raise notice 'RLS выключен на public.% — таблица НЕ защищена', r.relname;
      continue;
    end if;
    execute format('drop policy if exists cc_maintenance_block on public.%I', r.relname);
    execute format(
      'create policy cc_maintenance_block on public.%I as restrictive for all to anon, authenticated '
      'using ((select public.cc_maintenance_gate(%L))) with check ((select public.cc_maintenance_gate(%L)))',
      r.relname, v_slug, v_slug);
  end loop;
end $$;

-- ---------- адреса сайтов (из файлов CNAME их репозиториев; заполненные не трогаются) ----------
update public.cc_services s set url = v.url
from (values
  ('exam_trainer',    'https://exam.nmchv.ru'),
  ('geotrainer',      'https://www.geotrainer.nmchv.ru'),
  ('tutor',           'https://www.tutor.nmchv.ru'),
  ('teacher_diary',   'https://www.teacher.nmchv.ru'),
  ('terra_incognita', 'https://www.game.nmchv.ru'),
  ('web_wiki',        'https://wiki.nmchv.ru')
) as v(slug, url)
where s.slug = v.slug and s.url is null;

-- ---------- права на выполнение ----------
revoke all on function public.cc_access_denial(uuid, text) from public, anon, authenticated;
revoke all on function public.cc_my_access(text) from public;
grant execute on function public.cc_my_access(text) to anon, authenticated;
revoke all on function public.cc_set_user_block(uuid, uuid, boolean, text, timestamptz) from public, anon;
revoke all on function public.cc_user_blocks_list(uuid) from public, anon;
revoke all on function public.cc_set_service_access_mode(uuid, boolean) from public, anon;
revoke all on function public.cc_connection_status() from public, anon;
grant execute on function public.cc_set_user_block(uuid, uuid, boolean, text, timestamptz) to authenticated;
grant execute on function public.cc_user_blocks_list(uuid) to authenticated;
grant execute on function public.cc_set_service_access_mode(uuid, boolean) to authenticated;
grant execute on function public.cc_connection_status() to authenticated;
