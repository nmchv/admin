import { useState } from 'react';
import { Ban } from 'lucide-react';
import { ConfirmDialog } from '@/components/ui/Modal';
import { ErrorState, Skeleton } from '@/components/ui/States';
import { useToast } from '@/components/ui/Toast';
import { useAsync } from '@/hooks/useAsync';
import { useServices } from '@/lib/ServicesProvider';
import { fetchUserBlocks, setUserBlock } from '@/lib/supabase/api';
import { formatFullDateTime, fromLocalInput } from '@/utils/format';
import type { UserOverview } from '@/types';

interface Target {
  serviceId: string | null;
  name: string;
  blocked: boolean;
}

/** Закрыть или открыть доступ конкретному пользователю: целиком или по сервисам. */
export function UserBlocks({ overview, onChanged }: { overview: UserOverview; onChanged: () => void }) {
  const toast = useToast();
  const userId = overview.auth.id;
  const { rows, connections } = useServices();
  const blocks = useAsync(() => fetchUserBlocks(userId), [userId]);
  const protectedAccount = overview.is_super_admin || overview.is_admin;

  const [target, setTarget] = useState<Target | null>(null);
  const [reason, setReason] = useState('');
  const [until, setUntil] = useState('');
  const [busy, setBusy] = useState(false);
  const untilError = until && new Date(until).getTime() <= Date.now() ? 'Срок должен быть в будущем.' : null;

  const find = (id: string | null) => blocks.data?.find((b) => b.service_id === id);
  const globalBlock = find(null);

  const open = (t: Target) => {
    setReason('');
    setUntil('');
    setTarget(t);
  };

  const apply = async () => {
    if (!target) return;
    setBusy(true);
    try {
      await setUserBlock({
        userId,
        serviceId: target.serviceId,
        blocked: !target.blocked,
        reason: reason.trim() || null,
        expires: target.blocked ? null : fromLocalInput(until),
      });
      toast('success', target.blocked ? 'Блокировка снята' : 'Пользователь заблокирован');
      setTarget(null);
      blocks.reload();
      onChanged();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Не удалось выполнить операцию');
    } finally {
      setBusy(false);
    }
  };

  const line = (serviceId: string | null, name: string, note: string) => {
    const b = find(serviceId);
    return (
      <li key={serviceId ?? 'all'} className="flex flex-wrap items-center gap-3 px-5 py-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">{name}</p>
          <p className={`text-xs ${b ? 'text-bad' : 'text-muted'}`}>
            {b
              ? `Заблокирован${b.expires_at && new Date(b.expires_at).getFullYear() < 2100 ? ` до ${formatFullDateTime(b.expires_at)}` : ''}${b.reason ? ` · ${b.reason}` : ''}`
              : note}
          </p>
        </div>
        <button
          className={`btn !px-3 !py-1.5 !text-xs ${b ? '' : 'btn-danger'}`}
          disabled={protectedAccount}
          onClick={() => open({ serviceId, name, blocked: Boolean(b) })}
        >
          {b ? 'Разблокировать' : 'Заблокировать'}
        </button>
      </li>
    );
  };

  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-5 py-3.5">
        <Ban className="h-4 w-4 text-muted" />
        <h2 className="text-sm font-extrabold tracking-tight">Блокировка</h2>
        {protectedAccount && <span className="text-xs text-muted">Администраторов заблокировать нельзя.</span>}
      </div>
      {blocks.error ? (
        <ErrorState message={`${blocks.error}. Примените миграцию 0008 в Supabase.`} onRetry={blocks.reload} />
      ) : !blocks.data ? (
        <div className="p-4">
          <Skeleton className="h-24" />
        </div>
      ) : (
        <ul className="divide-y divide-line">
          {line(null, 'Весь аккаунт', 'Запрещает вход, завершает сессии и закрывает защищённые таблицы')}
          {rows.map(({ service }) => {
            const tables = connections?.find((c) => c.service_id === service.id)?.protected_tables ?? 0;
            return line(
              service.id,
              service.name,
              globalBlock
                ? 'Закрыт блокировкой всего аккаунта'
                : tables > 0
                  ? `Открыт · сервер защищает таблиц: ${tables}`
                  : 'Открыт · серверной защиты нет, блокировка возможна только в интерфейсе сайта с общим аккаунтом',
            );
          })}
        </ul>
      )}

      {target && (
        <ConfirmDialog
          title={`${target.blocked ? 'Разблокировать' : 'Заблокировать'}: ${target.name}`}
          confirmLabel={target.blocked ? 'Разблокировать' : 'Заблокировать'}
          danger={!target.blocked}
          busy={busy}
          disabled={Boolean(untilError)}
          onConfirm={() => void apply()}
          onClose={() => !busy && setTarget(null)}
        >
          <p className="text-sm text-muted">
            Пользователь: <span className="text-fg">{overview.auth.email ?? overview.auth.phone ?? userId}</span>
          </p>
          {!target.blocked && (
            <>
              <label className="block space-y-1.5">
                <span className="text-xs font-semibold text-muted">Причина (видна только администраторам)</span>
                <input className="input" value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} disabled={busy} />
              </label>
              <label className="block space-y-1.5">
                <span className="text-xs font-semibold text-muted">До (пусто — бессрочно)</span>
                <input className="input" type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} disabled={busy} />
                {untilError && <span className="text-xs text-bad">{untilError}</span>}
              </label>
            </>
          )}
        </ConfirmDialog>
      )}
    </section>
  );
}
