import { useState } from 'react';
import { Lock } from 'lucide-react';
import { ConfirmDialog } from '@/components/ui/Modal';
import { useToast } from '@/components/ui/Toast';
import { useAuth } from '@/lib/auth/AuthProvider';
import { useServices } from '@/lib/ServicesProvider';
import { setServiceAccessMode } from '@/lib/supabase/api';

/** Управляет требованием персональной выдачи; правила доступа по ролям настраиваются отдельно. */
export function AccessMode({ serviceId, name }: { serviceId: string; name: string }) {
  const toast = useToast();
  const { admin } = useAuth();
  const { connections, connectionsError, reload } = useServices();
  const c = connections?.find((x) => x.service_id === serviceId);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const apply = async () => {
    if (!c) return;
    setBusy(true);
    try {
      await setServiceAccessMode(serviceId, !c.require_grant);
      toast('success', c.require_grant ? 'Персональная выдача больше не обязательна' : 'Включено требование персональной выдачи');
      setConfirm(false);
      reload();
    } catch (e) {
      toast('error', e instanceof Error ? e.message : 'Не удалось изменить режим');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card p-5">
      <div className="flex flex-wrap items-center gap-3">
        <Lock className="h-[18px] w-[18px] text-muted" />
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-extrabold tracking-tight">Персональная выдача доступа</h3>
          <p className="text-xs text-muted">
            {connectionsError
              ? 'Примените миграцию 0008 в Supabase.'
              : !c
                ? 'Загрузка…'
                : c.require_grant
                ? 'Доступ открывает активная персональная выдача или разрешение роли; блокировки и персональные запреты сохраняются.'
                : 'Персональная выдача не обязательна. Настроенные ограничения по ролям и блокировки продолжают действовать.'}
          </p>
        </div>
        {c && (
          <button className="btn" disabled={admin?.role !== 'owner'} onClick={() => setConfirm(true)}>
            {c.require_grant ? 'Снять требование' : 'Требовать выдачу'}
          </button>
        )}
      </div>
      {c && admin?.role !== 'owner' && <p className="mt-2 text-xs text-muted">Менять режим может только владелец.</p>}

      {confirm && c && (
        <ConfirmDialog
          title={c.require_grant ? `Снять требование персональной выдачи: ${name}` : `Требовать персональную выдачу: ${name}`}
          confirmLabel="Подтвердить"
          danger={!c.require_grant}
          busy={busy}
          onConfirm={() => void apply()}
          onClose={() => !busy && setConfirm(false)}
        >
          <p className="text-sm leading-relaxed text-muted">
            {c.require_grant
              ? 'Персональная выдача больше не будет обязательной. Настроенные права ролей и блокировки продолжат действовать.'
              : 'Пользователи без персональной выдачи потеряют доступ, если для них не разрешено соответствующее право роли. Блокировки продолжат действовать.'}
          </p>
        </ConfirmDialog>
      )}
    </section>
  );
}
