/*!
 * nmchv maintenance guard
 *
 * Подключение: первым скриптом в head приложения — script с
 *   src="https://www.admin.nmchv.ru/maintenance.js" и атрибутом data-service="forms".
 * Для закрытого сервиса добавьте data-require-auth="true"; для аватара — data-avatar="true".
 *   Подробности: docs/connect-service.md в репозитории Control Center.
 *
 * Что делает:
 *  - до отрисовки приложения спрашивает у Supabase (RPC cc_get_maintenance), не на обслуживании ли сервис;
 *  - если да — полностью заменяет страницу на единую заглушку SYSTEM MAINTENANCE;
 *  - каждые 20 секунд и при возвращении на вкладку перепроверяет состояние;
 *  - запоминает последнее известное состояние: если сервис был закрыт, а Supabase
 *    временно не отвечает, заглушка остаётся (не дольше 6 часов);
 *  - сообщает панели, что заглушка подключена на сайте (RPC cc_guard_ping);
 *  - при data-require-auth закрывает интерфейс без входа и проверяет доступ через cc_my_access;
 *  - при data-avatar загружает общий аватар из профиля пользователя;
 *  - подключает статистику посещений analytics.js (отключается атрибутом data-analytics="off").
 *
 * Важно: это клиентская проверка — она скрывает интерфейс. Данные закрывает
 * серверная часть: миграция 0006 ставит RLS-политики на таблицы сервисов, поэтому
 * во время обслуживания БД недоступна пользователям, даже в обход этой страницы.
 * При включённом data-require-auth ошибка проверки доступа закрывает интерфейс.
 *
 * Значения __NMCHV_*__ подставляются при сборке Control Center (публичный anon key).
 */
(function () {
  'use strict';

  var CFG = { url: '__NMCHV_SUPABASE_URL__', key: '__NMCHV_SUPABASE_ANON_KEY__' };
  var script = document.currentScript;
  var service = script && script.getAttribute('data-service');
  var requireAuth = script && script.getAttribute('data-require-auth') === 'true';
  var showAvatar = script && script.getAttribute('data-avatar') === 'true';
  var widgetOnly = script && script.getAttribute('data-widget-only') === 'true';
  // Give the one-time SSO exchange time to finish before the guard replaces the page.
  var ssoCallbackDeadline = requireAuth && (window.NMCHV_SSO_PENDING || new URLSearchParams(window.location.search).has('nmchv_sso_code'))
    ? Date.now() + 20000
    : 0;
  if ((!service && !showAvatar) || !/^https?:\/\//.test(CFG.url) || !CFG.key) return;

  var POLL_MS = 20000;
  var CACHE_KEY = 'nmchv_mt_' + service;
  var CACHE_TTL_MS = 6 * 3600 * 1000;
  var FIRST_CHECK_TIMEOUT_MS = 2500;
  var REGISTER_MS = 10 * 60 * 1000;
  var inMaintenance = false;
  var isBlocked = false;
  var lastToken = null;
  var registeredAt = 0;
  var analyticsLoaded = false;
  var SESSION_KEYS = [
    script.getAttribute('data-storage-key'),
    'sb-' + CFG.url.replace(/^https?:\/\//, '').split('.')[0] + '-auth-token',
    'nmchv-forms-auth',
    'gt-nmchv-account-auth',
  ].filter(function (key, index, list) { return key && list.indexOf(key) === index; });
  var AUTH_ISSUER = CFG.url.replace(/\/$/, '') + '/auth/v1';
  var avatarWidget = null;
  var avatarToken = null;
  var avatarLoadingToken = null;

  // Прячем страницу до ответа, чтобы не мигал интерфейс. Не дольше FIRST_CHECK_TIMEOUT_MS.
  // data-hide="cached" — прятать, только если сервис при прошлой проверке был на обслуживании:
  // страница показывается сразу, без ожидания Supabase (если обслуживание включат — она заменится заглушкой).
  var hideMode = script.getAttribute('data-hide');
  var hider = null;
  if (service && (hideMode !== 'cached' || loadCacheEarly())) {
    hider = document.createElement('style');
    hider.textContent = 'html{visibility:hidden!important}';
    (document.head || document.documentElement).appendChild(hider);
  }
  var ssoPending = null;
  if (ssoCallbackDeadline) {
    ssoPending = document.createElement('div');
    ssoPending.setAttribute('role', 'status');
    ssoPending.textContent = 'Завершаем единый вход…';
    ssoPending.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:24px;background:#08090B;color:#F4F5F7;font:600 16px/1.5 Manrope,system-ui,sans-serif;text-align:center;visibility:visible!important';
    document.documentElement.appendChild(ssoPending);
  }
  function clearSsoPending() {
    if (ssoPending && ssoPending.parentNode) ssoPending.parentNode.removeChild(ssoPending);
    ssoPending = null;
  }
  function loadCacheEarly() {
    try {
      var c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      return !!(c && c.state && c.state.is_active && Date.now() - c.at < CACHE_TTL_MS);
    } catch (e) {
      return false;
    }
  }
  function unhide() {
    if (hider && hider.parentNode) hider.parentNode.removeChild(hider);
  }
  var hideTimer = service ? setTimeout(function () {
    if (ssoCallbackDeadline) {
      ssoCallbackDeadline = 0;
      clearSsoPending();
      if (requireAuth && !inMaintenance && !userToken()) {
        renderLogin('Не удалось завершить единый вход. Попробуйте войти ещё раз.');
      }
    }
    unhide();
  }, ssoCallbackDeadline ? 20000 : FIRST_CHECK_TIMEOUT_MS) : 0;
  function waitForSsoCallback() {
    if (!ssoCallbackDeadline) return false;
    if (Date.now() >= ssoCallbackDeadline) {
      ssoCallbackDeadline = 0;
      clearTimeout(hideTimer);
      clearSsoPending();
      unhide();
      return false;
    }
    return true;
  }
  function settleSsoCallback(error) {
    if (!ssoCallbackDeadline) return;
    ssoCallbackDeadline = 0;
    clearTimeout(hideTimer);
    clearSsoPending();
    unhide();
    if (error && requireAuth && !inMaintenance) renderLogin('Не удалось завершить единый вход. Попробуйте войти ещё раз.');
  }
  window.addEventListener('nmchv-sso-callback-complete', function () { settleSsoCallback(false); });
  window.addEventListener('nmchv-sso-callback-error', function () { settleSsoCallback(true); });
  if (requireAuth) {
    setTimeout(function () {
      var token = userToken();
      if (!inMaintenance && !token && !waitForSsoCallback()) renderLogin();
    }, FIRST_CHECK_TIMEOUT_MS);
  }

  function rpc(name, args, token) {
    return fetch(CFG.url + '/rest/v1/rpc/' + name, {
      method: 'POST',
      headers: {
        apikey: CFG.key,
        Authorization: 'Bearer ' + (token || CFG.key),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      cache: 'no-store',
    });
  }

  function saveCache(state) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), state: state }));
    } catch (e) {}
  }
  function loadCache() {
    try {
      var c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
      if (c && c.state && c.state.is_active && Date.now() - c.at < CACHE_TTL_MS) return c.state;
    } catch (e) {}
    return null;
  }

  function check() {
    return rpc('cc_get_maintenance', { p_slug: service })
      .then(function (r) {
        if (!r.ok) throw new Error('http ' + r.status);
        return r.json();
      })
      .then(function (rows) {
        var row = Array.isArray(rows) ? rows[0] : rows;
        var state = row || { is_active: false };
        saveCache(state);
        return state;
      });
  }

  // Сообщаем панели, что заглушка подключена (не чаще раза в 10 минут — ограничивает сама функция).
  function ping() {
    try {
      rpc('cc_guard_ping', { p_slug: service }).catch(function () {});
    } catch (e) {}
  }

  var STYLE =
    'html,body{margin:0;height:100%;background:#08090B;color:#F4F5F7;font-family:Manrope,"Segoe UI",system-ui,-apple-system,sans-serif}' +
    '.mt{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:32px 24px;text-align:center;' +
    'background:radial-gradient(ellipse at 50% 30%,rgba(91,141,239,.10),transparent 60%),#08090B}' +
    '.mt:before{content:"";position:absolute;inset:0;opacity:.35;pointer-events:none;' +
    'background-image:linear-gradient(#252A34 1px,transparent 1px),linear-gradient(90deg,#252A34 1px,transparent 1px);' +
    'background-size:56px 56px;-webkit-mask-image:radial-gradient(ellipse at center,#000 10%,transparent 70%);mask-image:radial-gradient(ellipse at center,#000 10%,transparent 70%)}' +
    '.mt>*{position:relative}' +
    '.mt svg{width:132px;height:132px;margin-bottom:28px}' +
    '.mt .gear{transform-origin:66px 66px;animation:mtspin 24s linear infinite}' +
    '@keyframes mtspin{to{transform:rotate(360deg)}}' +
    '.mt .tag{font-size:12px;font-weight:700;letter-spacing:.32em;color:#5B8DEF;margin:0 0 14px}' +
    '.mt h1{font-size:clamp(26px,5vw,38px);font-weight:800;letter-spacing:-.02em;margin:0 0 14px}' +
    '.mt .msg{max-width:480px;margin:0 0 18px;font-size:16px;line-height:1.6;color:#9299A7;white-space:pre-line;overflow-wrap:anywhere}' +
    '.mt .eta{margin:0;padding:10px 16px;border:1px solid #252A34;border-radius:12px;background:#111318;font-size:14px;color:#9299A7}' +
    '.mt .eta b{color:#F4F5F7;font-weight:700}' +
    '.mt .out{display:inline-block;padding:10px 18px;border:1px solid #252A34;border-radius:12px;background:#111318;color:#F4F5F7;text-decoration:none;font:inherit;font-size:14px;cursor:pointer}' +
    '.mt .brand{position:absolute;bottom:28px;left:0;right:0;font-size:13px;font-weight:800;letter-spacing:.04em;color:#9299A7}' +
    '.mt .brand span{color:#5B8DEF}' +
    '@media (prefers-reduced-motion:reduce){.mt .gear{animation:none}}';

  // Статичная доверенная иллюстрация (шестерёнка в рамке терминала).
  var ILLUSTRATION =
    '<svg viewBox="0 0 132 132" fill="none" aria-hidden="true">' +
    '<rect x="6" y="6" width="120" height="120" rx="28" fill="#111318" stroke="#252A34" stroke-width="2"/>' +
    '<g class="gear" stroke="#5B8DEF" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">' +
    '<circle cx="66" cy="66" r="14"/>' +
    '<path d="M66 30v10M66 92v10M30 66h10M92 66h10M40.5 40.5l7 7M84.5 84.5l7 7M40.5 91.5l7-7M84.5 47.5l7-7"/>' +
    '</g></svg>';

  /** Действующий access-токен вошедшего пользователя или null. Токен уходит только в тот же проект Supabase. */
  function userToken() {
    for (var i = 0; i < SESSION_KEYS.length; i++) {
      try {
        var s = JSON.parse(localStorage.getItem(SESSION_KEYS[i]) || 'null');
        if (!s || !s.access_token) continue;
        var part = s.access_token.split('.')[1];
        if (!part) continue;
        part = part.replace(/-/g, '+').replace(/_/g, '/');
        while (part.length % 4) part += '=';
        var claims = JSON.parse(atob(part));
        var expiresAt = Math.min(Number(s.expires_at || claims.exp), Number(claims.exp));
        if (claims.iss === AUTH_ISSUER && expiresAt * 1000 > Date.now()) return s.access_token;
      } catch (e) {}
    }
    return null;
  }

  function userId(token) {
    try {
      var part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      while (part.length % 4) part += '=';
      return JSON.parse(atob(part)).sub || null;
    } catch (e) {
      return null;
    }
  }

  function syncAvatarWidget(token) {
    if (!showAvatar) return;
    if (!token) {
      if (avatarWidget && avatarWidget.destroy) avatarWidget.destroy();
      avatarWidget = null;
      avatarToken = null;
      avatarLoadingToken = null;
      return;
    }
    if (token === avatarToken || token === avatarLoadingToken) return;

    var id = userId(token);
    if (!id) {
      console.error('[NMCHV] Не удалось определить пользователя для аватара.');
      return;
    }
    avatarLoadingToken = token;
    var query = new URLSearchParams({ select: 'avatar_config', id: 'eq.' + id });
    fetch(CFG.url + '/rest/v1/profiles?' + query.toString(), {
      headers: { apikey: CFG.key, Authorization: 'Bearer ' + token },
      cache: 'no-store',
    })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.json();
      })
      .then(function (rows) {
        if (userToken() !== token) return;
        if (!Array.isArray(rows) || !rows[0]) throw new Error('Профиль пользователя не найден');
        var config = rows[0].avatar_config;
        return import('https://www.avatar.nmchv.ru/embed/v1/avatar.js').then(function (module) {
          if (userToken() !== token) return;
          var options = {
            assetsBase: 'https://www.avatar.nmchv.ru/',
            config: config || module.DEFAULT_CONFIG,
            size: 'small',
            dialog: {
              title: 'Аватар NMCHV',
              content: 'Ваш персональный аватар используется в сервисах экосистемы. Настроить его можно в редакторе аватара.',
              actions: [
                {
                  label: 'Настроить аватар',
                  primary: true,
                  onClick: function () {
                    window.open('https://www.avatar.nmchv.ru/', '_blank', 'noopener,noreferrer');
                  },
                },
                {
                  label: 'Открыть кабинет',
                  onClick: function () {
                    window.open('https://www.login.nmchv.ru/', '_blank', 'noopener,noreferrer');
                  },
                },
              ],
            },
          };
          if (avatarWidget) {
            var update = avatarWidget.setConfig(options.config);
            avatarToken = token;
            return update;
          }
          avatarWidget = module.createAvatarWidget(options);
          avatarToken = token;
        });
      })
      .catch(function (error) {
        console.error('[NMCHV] Не удалось загрузить аватар пользователя.', error);
      })
      .then(function () {
        avatarLoadingToken = null;
        if (userToken() && userToken() !== token) syncAvatarWidget(userToken());
      });
  }

  var DENIAL_TEXT = {
    blocked_all: 'Ваша учётная запись заблокирована администратором.',
    blocked_service: 'Администратор закрыл вам доступ к этому сервису.',
    access_disabled: 'Ваш доступ к этому сервису отключён.',
    no_grant: 'Доступ к этому сервису не открыт для вашей роли. Обратитесь к администратору.',
    access_check_failed: 'Не удалось проверить доступ. Обновите страницу или попробуйте позже.',
  };

  function checkUser() {
    var token = userToken();
    if (waitForSsoCallback()) return;
    if (showAvatar) syncAvatarWidget(token);
    if (!token) {
      if (requireAuth && !inMaintenance) renderLogin();
      return;
    }
    rpc('cc_my_access', { p_slug: service }, token)
      .then(function (r) {
        if (!r.ok) throw new Error('http ' + r.status);
        return r.json();
      })
      .then(function (a) {
        if (inMaintenance) return;
        if (a && a.allowed === false) {
          if (currentDenial !== (a.reason || 'no_grant')) renderBlocked(a.reason || 'no_grant');
        } else if (isBlocked) {
          location.reload();
        } else if (Date.now() - registeredAt > REGISTER_MS) {
          registeredAt = Date.now();
          rpc('cc_register_service_user', { p_service: service }, token).catch(function () {});
        }
        if (requireAuth && !isBlocked) loadAnalytics();
      })
      .catch(function (error) {
        if (requireAuth && !inMaintenance) {
          console.error('[NMCHV] Не удалось проверить доступ к сервису.', error);
          if (currentDenial !== 'access_check_failed') renderBlocked('access_check_failed');
        }
      });
  }

  function loadAnalytics() {
    if (analyticsLoaded || script.getAttribute('data-analytics') === 'off' || !script.src) return;
    analyticsLoaded = true;
    var a = document.createElement('script');
    a.src = new URL('analytics.js', script.src).href;
    a.async = true;
    a.onload = function () {
      if (window.NMCHV_ANALYTICS) window.NMCHV_ANALYTICS.init({ service: service });
    };
    (document.head || document.documentElement).appendChild(a);
  }

  function formatEta(iso) {
    if (!iso) return null;
    var d = new Date(iso);
    if (isNaN(d.getTime()) || d.getTime() < Date.now()) return null;
    try {
      return d.toLocaleString('ru-RU', { dateStyle: 'long', timeStyle: 'short' });
    } catch (e) {
      return d.toLocaleString();
    }
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text; // только textContent — сообщение администратора не интерпретируется как HTML
    return n;
  }

  /** Заменяет всю страницу пустым каркасом заглушки и возвращает body. */
  function shell(titleText) {
    try {
      window.stop();
    } catch (e) {}

    var html = document.documentElement;
    while (html.firstChild) html.removeChild(html.firstChild);
    var head = document.createElement('head');
    var body = document.createElement('body');
    html.appendChild(head);
    html.appendChild(body);

    var meta = document.createElement('meta');
    meta.name = 'viewport';
    meta.content = 'width=device-width, initial-scale=1';
    head.appendChild(meta);
    var title = document.createElement('title');
    title.textContent = titleText;
    head.appendChild(title);
    head.appendChild(el('style', null, STYLE));
    html.style.visibility = 'visible';
    return body;
  }

  var currentDenial = null;

  function renderLogin(message) {
    if (currentDenial === 'login_required') return;
    isBlocked = true;
    currentDenial = 'login_required';
    var body = shell('Войдите в аккаунт — nmchv');
    var root = el('div', 'mt');
    root.setAttribute('role', 'alert');
    root.appendChild(el('p', 'tag', 'NMCHV ACCOUNT'));
    root.appendChild(el('h1', null, 'Сначала войдите в аккаунт'));
    root.appendChild(el('p', 'msg', message || 'Для использования этого сервиса нужно войти через общий аккаунт NMCHV.'));
    var login = el('button', 'out', 'Войти в аккаунт');
    login.type = 'button';
    login.setAttribute('data-nmchv-sso', '');
    root.appendChild(login);
    var account = el('a', 'out', 'Открыть личный кабинет');
    account.href = 'https://www.login.nmchv.ru/';
    account.rel = 'noopener noreferrer';
    root.appendChild(account);
    body.appendChild(root);
    if (showAvatar) syncAvatarWidget(null);
  }

  function renderBlocked(reason) {
    isBlocked = true;
    currentDenial = reason;
    var body = shell('Доступ закрыт — nmchv');
    var root = el('div', 'mt');
    root.setAttribute('role', 'alert');
    root.appendChild(el('p', 'tag', 'ACCESS DENIED'));
    root.appendChild(el('h1', null, 'Доступ закрыт'));
    root.appendChild(el('p', 'msg', DENIAL_TEXT[reason] || 'Доступ к этому сервису закрыт.'));
    if (reason === 'access_check_failed') {
      var retry = el('button', 'out', 'Повторить проверку');
      retry.type = 'button';
      retry.onclick = function () { location.reload(); };
      root.appendChild(retry);
    }
    var out = el('button', 'out', 'Выйти из аккаунта');
    out.type = 'button';
    out.onclick = function () {
      try {
        for (var i = 0; i < SESSION_KEYS.length; i++) localStorage.removeItem(SESSION_KEYS[i]);
      } catch (e) {}
      location.reload();
    };
    root.appendChild(out);
    body.appendChild(root);
  }

  function render(state) {
    inMaintenance = true;
    var body = shell('Технические работы — nmchv');

    var root = el('div', 'mt');
    root.setAttribute('role', 'alert');
    var art = document.createElement('div');
    art.innerHTML = ILLUSTRATION;
    root.appendChild(art.firstChild);
    root.appendChild(el('p', 'tag', 'SYSTEM MAINTENANCE'));
    root.appendChild(el('h1', null, 'Ведутся технические работы'));
    root.appendChild(el('p', 'msg', state.message || 'Сервис временно недоступен. Мы скоро вернёмся.'));

    var eta = formatEta(state.scheduled_until);
    var etaEl = el('p', 'eta');
    etaEl.appendChild(document.createTextNode('Ожидаемое время восстановления: '));
    etaEl.appendChild(el('b', null, eta || 'уточняется'));
    root.appendChild(etaEl);

    var brand = el('div', 'brand');
    brand.appendChild(el('span', null, 'nm'));
    brand.appendChild(document.createTextNode('chv'));
    root.appendChild(brand);

    body.appendChild(root);
  }

  function tick(isFirst) {
    if (!service) return;
    check().then(
      function (state) {
        if (isFirst) {
          if (!waitForSsoCallback()) {
            clearTimeout(hideTimer);
            unhide();
          }
        }
        if (state.is_active && !inMaintenance) render(state);
        else if (!state.is_active && inMaintenance) location.reload();
        // после render: window.stop() внутри него отменил бы уже начатый запрос
        if (isFirst) ping();
        if (!state.is_active && !inMaintenance) {
          checkUser();
          if (!requireAuth && !isBlocked) loadAnalytics();
        }
      },
      function () {
        if (isFirst) {
          var awaitingSso = waitForSsoCallback();
          // сервис был закрыт, а проверить сейчас нельзя — остаёмся на заглушке
          var known = loadCache();
          if (known && !inMaintenance) {
            render(known);
          } else if (!awaitingSso) {
            clearTimeout(hideTimer);
            unhide();
          }
          if (requireAuth) checkUser();
        }
      }
    );
  }

  if (widgetOnly) {
    var widgetToken = userToken();
    syncAvatarWidget(widgetToken);
    setInterval(function () {
      var token = userToken();
      if (token !== widgetToken) {
        widgetToken = token;
        syncAvatarWidget(token);
      }
    }, 2000);
    return;
  }

  lastToken = userToken();
  if (showAvatar) syncAvatarWidget(lastToken);
  tick(true);
  // вход выполняется уже после загрузки страницы — проверяем сразу, не дожидаясь опроса
  setInterval(function () {
    var t = userToken();
    if (t !== lastToken) {
      lastToken = t;
      registeredAt = 0;
      if (showAvatar) syncAvatarWidget(t);
      if (!inMaintenance) checkUser();
    }
  }, 2000);
  setInterval(function () {
    tick(false);
  }, POLL_MS);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') tick(false);
  });
})();
