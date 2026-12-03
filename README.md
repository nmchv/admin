# nmchv Control Center

Единая административная панель экосистемы nmchv. React + Vite + TypeScript + Tailwind, данные и авторизация — Supabase, хостинг — GitHub Pages (`www.admin.nmchv.ru`).

## Статус реализации

| Этап | Содержание | Статус |
|---|---|---|
| 1. Основа | Каркас, дизайн-система, Sidebar/Header, Dashboard, Supabase, авторизация, миграция | ✅ готово |
| 2. Управление сервисами | Реестр, обслуживание (индивидуальное/глобальное), страница обслуживания | ✅ готово |
| 3. Аналитика | Analytics SDK, приём событий, раздел Analytics | ✅ готово |
| 4. Мониторинг | Серверные проверки (GitHub Actions), uptime, история сбоев, инфраструктура Supabase | ✅ готово |
| 5. Дополнительно | Users, System Logs, центр уведомлений, настройки, управление администраторами | ✅ готово |

Функции, которых нет (например, push/e-mail-уведомления), в интерфейсе помечены как «запланировано» — без имитации данных.

## Локальный запуск

```bash
npm install
cp .env.example .env   # заполнить VITE_SUPABASE_URL и VITE_SUPABASE_ANON_KEY
npm run dev
```

Проверки: `npm run typecheck`, `npm run build`.

На странице входа доступен переход через центральный аккаунт NMCHV. Регистрация пользователей остаётся в `www.login.nmchv.ru`; Admin дополнительно проверяет полномочия по собственным защищённым административным данным.

## Подключение Supabase

1. **Сначала изучите существующую БД** (Table Editor / `\dt public.*`). Миграция только добавляет объекты с префиксом `cc_` и ничего не удаляет и не меняет, но убедитесь, что имена `cc_*` свободны.
2. Для новой БД примените миграции `0001`–`0010` по порядку в SQL Editor. Для уже работающей БД сначала сверяйте существующие таблицы, функции и RLS: SQL Editor-применения не обязательно отражены в CLI-журнале миграций, поэтому не запускайте `supabase db push` до сверки истории и схемы. Если baseline `0001`–`0008` уже присутствует, проверьте его фактически и применяйте только отсутствующие `0009_service_catalog_urls.sql` и `0010_authenticated_analytics.sql` после резервного копирования.
3. В **Authentication → Users** создайте пользователя (email + пароль). В **Authentication → Providers → Email** отключите «Allow new users to sign up» — публичной регистрации быть не должно.
4. Сделайте его администратором (SQL Editor):
   ```sql
   insert into public.cc_admin_users (auth_user_id, role)
   select id, 'owner' from auth.users where email = 'you@example.com';
   ```
5. Заполните URL и репозитории сервисов: **Services → карточка сервиса → Изменить** (в seed они намеренно пустые).

### Безопасность
- В клиенте только публичный anon key. `service_role` key в репозиторий и в сборку не попадает никогда.
- RLS включён на всех таблицах; анонимный доступ закрыт. Единственный публичный вызов — RPC `cc_get_maintenance(slug)`, отдающий только флаг/сообщение/дату обслуживания.
- Роль проверяется на сервере (`cc_is_admin()` / `cc_require_admin()`), в т. ч. внутри каждого RPC. Прямые записи в таблицы с клиента запрещены RLS; изменения идут только через SECURITY DEFINER функции (`cc_set_maintenance`, `cc_set_global_maintenance`, `cc_upsert_service`), которые заодно пишут журналы в той же транзакции.
- Проверьте RLS: из-под anon-ключа `select * from cc_services` должен вернуть 0 строк/ошибку.

## GitHub Pages

1. Репозиторий `nmchv/control-center`, ветка `main`.
2. **Settings → Pages → Source: GitHub Actions**.
3. **Settings → Secrets and variables → Actions**: добавьте `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` (публичный publishable/anon key основного проекта) и (после выпуска в Settings → Сервисы и мониторинг) `MONITOR_TOKEN`.
4. DNS: `CNAME www.admin → nmchv.github.io`. Файл `public/CNAME` содержит `www.admin.nmchv.ru`. После публикации включите **Enforce HTTPS**.
5. Роутинг — HashRouter (`/#/services`), поэтому SPA-fallback для GitHub Pages не нужен.

Workflow `.github/workflows/deploy.yml`: `npm ci` → typecheck → build → публикация. Во время сборки публичные URL и anon key подставляются в `maintenance.js`.

## Структура

```
src/components/{layout,dashboard,ui}   UI
src/pages                              экраны
src/lib/{supabase,auth}                доступ к данным и авторизация
src/utils                              статусы, форматирование
supabase/migrations                    SQL
```

## Подключение сервисов

Новый сервис регистрируется в **Services → Добавить сервис** — код панели менять не нужно. Подключение к странице обслуживания: [docs/connect-service.md](docs/connect-service.md). Подключение аналитики: [docs/analytics-sdk.md](docs/analytics-sdk.md). Мониторинг и учёт пользователей: [docs/monitoring.md](docs/monitoring.md).

## Блокировки, доступ и показатели

Включение, проверка и ограничения: [docs/enforcement.md](docs/enforcement.md).
Главный сайт (`web`) и GeoTrainer не требуют ролевого или персонального grant; сервисные настройки обслуживания остаются независимыми.
