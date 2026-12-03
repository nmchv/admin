begin;

update public.cc_service_access a
set require_grant = true,
    role_access_required = false,
    updated_at = now()
from public.cc_services s
where a.service_id = s.id
  and s.slug = 'web_test';

delete from public.permissions p
where p.permission_key = 'web_test.access'
  and not exists (
    select 1 from public.role_permissions rp where rp.permission_id = p.id
  )
  and not exists (
    select 1 from public.user_permission_overrides o where o.permission_id = p.id
  );

notify pgrst, 'reload schema';
commit;
