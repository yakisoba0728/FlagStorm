/**
 * 사용자 탭 — 플랫폼 스코프 사용자 역할 관리 (FR-U2).
 *
 * GET /admin/users 로 사용자 목록을 조회하고, 각 사용자의 역할을
 * PATCH /admin/users/:userId {role} 로 변경한다. 역할: player/author/
 * organizer/admin. 변경 성공 시 토스트로 알린다.
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { UserRole } from '@flagstorm/shared';
import { ApiError } from '../../api/client';
import { adminApi } from '../../api/adminClient';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { EmptyState, ErrorState, Skeleton } from '../ui/feedback';
import { selectClass, tdClass, thClass, trClass } from './adminClasses';

const ROLES: UserRole[] = ['player', 'author', 'organizer', 'admin'];

function roleLabelKey(role: UserRole): string {
  return `ops.users.role${role.charAt(0).toUpperCase()}${role.slice(1)}`;
}

/** 사용자 탭 — 역할 관리 테이블 (플랫폼 스코프, 이벤트 아님) */
export function AdminUsersTab() {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  /** 사용자별 선택된 역할 (userId → role) */
  const [roles, setRoles] = useState<Record<string, UserRole>>({});
  const [savingId, setSavingId] = useState<string | null>(null);

  const usersQuery = useQuery({
    queryKey: ['admin-users'],
    queryFn: () => adminApi.listUsers(),
  });

  // 조회된 사용자 역할로 초기화 (서버 데이터 수신 시, 로컬 편집 보존)
  useEffect(() => {
    if (usersQuery.data) {
      const next: Record<string, UserRole> = {};
      for (const user of usersQuery.data) {
        next[user.id] = roles[user.id] ?? user.role;
      }
      setRoles(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usersQuery.data]);

  const users = usersQuery.data ?? [];

  async function handleSave(userId: string) {
    if (savingId) return;
    const role = roles[userId];
    if (!role) return;
    setSavingId(userId);
    try {
      const updated = await adminApi.updateUserRole(userId, role);
      toast.success(
        t('ops.users.saved', { name: updated.displayName, role: t(roleLabelKey(role)) }),
      );
      void queryClient.invalidateQueries({ queryKey: ['admin-users'] });
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.message ? err.message : t('ops.users.saveError'),
      );
    } finally {
      setSavingId(null);
    }
  }

  return (
    <section aria-labelledby="admin-users-heading" className="flex flex-col gap-3">
      <h2 id="admin-users-heading" className="sr-only">
        {t('ops.users.heading')}
      </h2>

      {usersQuery.isError && (
        <ErrorState
          message={t('ops.users.loadError')}
          onRetry={() => void usersQuery.refetch()}
        />
      )}

      {usersQuery.isPending && (
        <div className="flex flex-col gap-2" aria-busy="true">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </div>
      )}

      {usersQuery.isSuccess && users.length === 0 && (
        <EmptyState title={t('ops.users.empty')} />
      )}

      {users.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full caption-bottom text-sm">
            <thead>
              <tr className="border-b border-line bg-surface-2/50">
                <th scope="col" className={thClass}>{t('admin.columnUser')}</th>
                <th scope="col" className={thClass}>{t('auth.email')}</th>
                <th scope="col" className={thClass}>{t('admin.columnRole')}</th>
                <th scope="col" className={`${thClass} text-right`}>{t('admin.columnActions')}</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => {
                const selected = roles[user.id] ?? user.role;
                return (
                  <tr key={user.id} className={trClass}>
                    <td className={`${tdClass} font-medium`}>{user.displayName}</td>
                    <td className={`${tdClass} text-muted`}>{user.email}</td>
                    <td className={tdClass}>
                      <select
                        className={`${selectClass} max-w-44`}
                        value={selected}
                        onChange={(e) =>
                          setRoles((prev) => ({
                            ...prev,
                            [user.id]: e.target.value as UserRole,
                          }))
                        }
                        aria-label={t('ops.users.roleLabel', { name: user.displayName })}
                      >
                        {ROLES.map((role) => (
                          <option key={role} value={role}>
                            {t(roleLabelKey(role))}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className={`${tdClass} text-right`}>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => void handleSave(user.id)}
                        disabled={savingId !== null || selected === user.role}
                      >
                        {savingId === user.id ? t('ops.users.saving') : t('ops.users.save')}
                      </Button>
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

export default AdminUsersTab;