import { Link } from 'react-router-dom';
import { useServices } from '@/lib/ServicesProvider';
import { ErrorState, Skeleton } from '@/components/ui/States';
import { formatNumber, formatRelative } from '@/utils/format';

const when = (iso: string | null) =>
  iso ? <span>{formatRelative(iso)}</span> : <span className="text-warn">не было</span>;

/** Откуда берутся показатели: по каждому сервису — какие сигналы действительно приходили. */
export function ConnectionStatus() {
  const { rows, connections, connectionsError, reload } = useServices();
  const byId = new Map((connections ?? []).map((c) => [c.service_id, c]));

  return (
    <section className="card overflow-hidden">
      <div className="border-b border-line px-5 py-3.5">
        <h2 className="text-sm font-extrabold tracking-tight">Что реально подключено</h2>
        <p className="mt-0.5 text-xs text-muted">Время последнего полученного сигнала по каждому источнику.</p>
      </div>
      {connectionsError ? (
        <ErrorState message={`${connectionsError}. Примените миграцию 0008 в Supabase.`} onRetry={reload} />
      ) : !connections ? (
        <div className="p-4">
          <Skeleton className="h-24" />
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="text-xs text-muted">
              <tr className="border-b border-line">
                {['Сервис', 'Скрипт на сайте', 'Статистика', 'Проверка доступности', 'Пользователей замечено', 'Таблиц под защитой'].map((h) => (
                  <th key={h} className="px-4 py-2.5 font-semibold">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map(({ service }) => {
                const c = byId.get(service.id);
                return (
                  <tr key={service.id}>
                    <td className="px-4 py-2.5 font-semibold">
                      <Link to={`/services/${service.slug}`} className="hover:text-accent">{service.name}</Link>
                    </td>
                    <td className="px-4 py-2.5">{when(c?.guard_seen_at ?? null)}</td>
                    <td className="px-4 py-2.5">{when(c?.last_event_at ?? null)}</td>
                    <td className="px-4 py-2.5">
                      {!service.url ? <span className="text-warn">не указан URL</span> : when(c?.last_check_at ?? null)}
                    </td>
                    <td className="px-4 py-2.5 tabular-nums">
                      {c?.registered_users ? formatNumber(c.registered_users) : <span className="text-muted">—</span>}
                    </td>
                    <td className="px-4 py-2.5 tabular-nums">
                      {c?.protected_tables ? c.protected_tables : <span className="text-muted">нет</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
