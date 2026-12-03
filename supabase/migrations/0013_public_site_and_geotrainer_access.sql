begin;

insert into public.cc_service_access (service_id, require_grant, role_access_required)
select s.id, false, false
from public.cc_services s
where s.slug in ('web', 'geotrainer')
on conflict (service_id) do update
set require_grant = false,
    role_access_required = false,
    updated_at = now();

notify pgrst, 'reload schema';
commit;
