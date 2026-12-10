/**
 * 사용자 역할 관리 (FR-U2) — 플랫폼 스코프 역할 승격.
 *
 * GET /admin/users 로 사용자 목록을 조회하고, 각 사용자의 역할을
 * PATCH /admin/users/:userId {role} 로 변경한다. 역할: player/author/
 * organizer/admin (리뷰의 "writer"는 author에 해당).
 *
 * 접근성(NFR-4): 각 행에 라벨된 셀렉트, 결과 메시지 aria-live.
 * i18n(NFR-5): 모든 문자열은 t('ops.users.*') 키.
 */
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { UserRole } from '@flagstorm/shared';
import { ApiError } from '../api/client';
import { adminApi } from '../api/adminClient';
import { useI18n } from '../i18n';

const ROLES: UserRole[] = ['player', 'author', 'organizer', 'admin'];

/** 사용자 역할 관리 섹션 — AdminPage에 임베드된다 (플랫폼 스코프) */
export function UserRoleManager() {
  const { t } = useI18n();
  const queryClient = useQueryClient();

  /** 사용자별 선택된 역할 (userId → role) */
  const [roles, setRoles] = useState<Record<string, UserRole>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const usersQuery = useQuery({
    queryKey: ['admin-users'],
    queryFn: () => adminApi.listUsers(),
  });

  // 조회된 사용자 역할로 초기화 (서버 데이터 수신 시)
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

  async function handleSave(userId: string, displayName: string) {
    if (savingId) return;
    const role = roles[userId];
    if (!role) return;
    setSavingId(userId);
    setMessage(null);
    try {
      const updated = await adminApi.updateUserRole(userId, role);
      setMessage({
        kind: 'ok',
        text: t('ops.users.saved', { name: updated.displayName, role: roleLabel(role) }),
      });
      void queryClient.invalidateQueries({ queryKey: ['admin-users'] });
    } catch (err) {
      setMessage({
        kind: 'error',
        text:
          err instanceof ApiError && err.message ? err.message : t('ops.users.saveError'),
      });
    } finally {
      setSavingId(null);
    }
  }

  function roleLabel(role: UserRole): string {
    return t(`ops.users.role${role.charAt(0).toUpperCase()}${role.slice(1)}`);
  }

  return (
    <section className="card" aria-labelledby="user-role-heading">
      <h2 id="user-role-heading" className="section-heading" style={{ marginTop: 0 }}>
        {t('ops.users.heading')}
      </h2>

      {usersQuery.isPending && <p>{t('common.loading')}</p>}
      {usersQuery.isError && <p className="form-error">{t('ops.users.loadError')}</p>}

      {usersQuery.isSuccess && users.length === 0 && (
        <p className="empty-state">{t('ops.users.empty')}</p>
      )}

      {usersQuery.isSuccess && users.length > 0 && (
        <ul className="hint-list">
          {users.map((user) => (
            <li key={user.id} className="hint-item">
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: '160px' }}>
                  <strong>{user.displayName}</strong>
                  <div className="hint-cost">{user.email}</div>
                </div>
                <label style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                  <span className="hint-cost">{t('ops.users.roleLabel', { name: user.displayName })}</span>
                  <select
                    value={roles[user.id] ?? user.role}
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
                        {roleLabel(role)}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  className="btn btn-small btn-primary"
                  onClick={() => void handleSave(user.id, user.displayName)}
                  disabled={savingId !== null || (roles[user.id] ?? user.role) === user.role}
                >
                  {savingId === user.id ? t('ops.users.saving') : t('ops.users.save')}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {message && (
        <p
          className={message.kind === 'ok' ? 'field-error' : 'form-error'}
          role={message.kind === 'ok' ? 'status' : 'alert'}
          style={message.kind === 'ok' ? { color: 'var(--success)' } : undefined}
        >
          {message.text}
        </p>
      )}
    </section>
  );
}

export default UserRoleManager;