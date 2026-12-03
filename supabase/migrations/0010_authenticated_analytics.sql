-- Associate analytics events with verified Supabase users when a valid session
-- is supplied. Anonymous events remain anonymous and existing rows are retained.
alter table public.cc_analytics_events
  add column if not exists user_id uuid references auth.users (id) on delete set null;

create index if not exists cc_events_user_created_idx
  on public.cc_analytics_events (user_id, created_at desc)
  where user_id is not null;

create or replace function public.cc_track_events(p_service text, p_events jsonb)
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  v_id      uuid;
  v_user    uuid := auth.uid();
  v_enabled jsonb;
  v_country text;
  v_recent  integer;
begin
  if p_events is null or jsonb_typeof(p_events) <> 'array'
     or jsonb_array_length(p_events) = 0 or jsonb_array_length(p_events) > 20 then
    return;
  end if;

  select st.value into v_enabled from public.cc_system_settings st where st.key = 'analytics.enabled';
  if v_enabled = 'false'::jsonb then
    return;
  end if;

  select sv.id into v_id from public.cc_services sv where sv.slug = p_service and sv.is_enabled;
  if v_id is null then
    return;
  end if;

  select count(*)::integer into v_recent
  from public.cc_analytics_events ev
  where ev.anonymous_visitor_id = left(coalesce(p_events -> 0 ->> 'v', ''), 64)
    and ev.created_at > now() - interval '1 minute';
  if v_recent >= 120 then
    return;
  end if;

  begin
    v_country := upper(nullif((current_setting('request.headers', true)::json) ->> 'cf-ipcountry', ''));
  exception when others then
    v_country := null;
  end;
  if v_country is null or v_country !~ '^[A-Z]{2}$' or v_country in ('XX', 'T1') then
    v_country := null;
  end if;

  insert into public.cc_analytics_events
    (service_id, user_id, event_type, page_path, session_id, anonymous_visitor_id,
     device_type, browser, operating_system, referrer, country)
  select
    v_id,
    v_user,
    e ->> 't',
    left(e ->> 'p', 256),
    left(e ->> 's', 64),
    left(e ->> 'v', 64),
    case when e ->> 'd' in ('desktop', 'mobile', 'tablet') then e ->> 'd' else 'other' end,
    left(e ->> 'b', 64),
    left(e ->> 'o', 64),
    left(e ->> 'r', 253),
    v_country
  from jsonb_array_elements(p_events) e
  where jsonb_typeof(e) = 'object'
    and (e ->> 't' in ('page_view', 'session_start', 'session_end')
         or e ->> 't' ~ '^event:[a-z0-9_.-]{1,48}$')
    and char_length(coalesce(e ->> 's', '')) >= 8
    and char_length(coalesce(e ->> 'v', '')) >= 8;
end $$;

create or replace function public.cc_user_service_analytics(
  p_user uuid, p_from timestamptz, p_to timestamptz
)
returns table (
  service_id uuid,
  service_slug text,
  service_name text,
  page_views bigint,
  sessions bigint,
  last_seen timestamptz
)
language plpgsql stable security definer
set search_path = public
as $$
begin
  perform public.cc_require_admin();
  if p_user is null or p_from is null or p_to is null or p_to <= p_from then
    raise exception 'invalid_analytics_range' using errcode = '22023';
  end if;

  return query
  select s.id, s.slug, s.name,
         count(*) filter (where e.event_type = 'page_view'),
         count(distinct e.session_id),
         max(e.created_at)
  from public.cc_analytics_events e
  join public.cc_services s on s.id = e.service_id
  where e.user_id = p_user
    and e.created_at >= p_from
    and e.created_at < p_to
  group by s.id, s.slug, s.name
  order by max(e.created_at) desc;
end $$;

revoke all on function public.cc_user_service_analytics(uuid, timestamptz, timestamptz) from public, anon;
grant execute on function public.cc_user_service_analytics(uuid, timestamptz, timestamptz) to authenticated;
