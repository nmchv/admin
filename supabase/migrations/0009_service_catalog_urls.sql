-- Register ecosystem services and enforce their canonical www hostnames.
-- Safe to apply after migrations 0001-0008; existing service records are retained.
insert into public.cc_services (slug, name, github_repository) values
  ('forms', 'Forms', 'nmchv/forms'),
  ('account', 'Account', 'nmchv/account'),
  ('avatar', 'Avatar', 'nmchv/avatar'),
  ('web', 'NMCHV Web', 'nmchv/web')
on conflict (slug) do nothing;

insert into public.cc_maintenance_settings (service_id, is_global, is_active)
select s.id, false, false
from public.cc_services s
where not exists (
  select 1
  from public.cc_maintenance_settings m
  where m.service_id = s.id and not m.is_global
);

update public.cc_services s
set url = v.url
from (values
  ('exam_trainer', 'https://www.exam.nmchv.ru'),
  ('geotrainer', 'https://www.geotrainer.nmchv.ru'),
  ('terra_incognita', 'https://www.game.nmchv.ru'),
  ('tutor', 'https://www.tutor.nmchv.ru'),
  ('teacher_diary', 'https://www.teacher.nmchv.ru'),
  ('web_wiki', 'https://www.wiki.nmchv.ru'),
  ('appointment', 'https://www.appointment.nmchv.ru'),
  ('forms', 'https://www.forms.nmchv.ru'),
  ('account', 'https://www.login.nmchv.ru'),
  ('avatar', 'https://www.avatar.nmchv.ru'),
  ('web', 'https://www.nmchv.ru')
) as v(slug, url)
where s.slug = v.slug and s.url is distinct from v.url;
