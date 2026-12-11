import type { HTMLAttributes, ReactNode } from 'react';
import * as SeparatorPrimitive from '@radix-ui/react-separator';
import { AlertTriangle, Inbox, type LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';
import { Button } from './button';

/**
 * 상태 컴포넌트 — 로딩 스켈레톤 / 빈 상태 / 오류 상태 / 구분선.
 * 빈·오류 상태는 아이콘 + 제목 + 설명 + 선택적 액션으로 일관되게 표현한다.
 */
export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('animate-pulse rounded-lg bg-surface-2', className)}
      {...props}
    />
  );
}

export function EmptyState({
  icon: Icon = Inbox,
  title,
  description,
  action,
  className,
}: {
  icon?: LucideIcon;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-line bg-surface/50 px-6 py-12 text-center',
        className,
      )}
    >
      <div className="flex h-12 w-12 items-center justify-center rounded-full bg-surface-2">
        <Icon className="h-6 w-6 text-muted" aria-hidden />
      </div>
      <div>
        <p className="text-sm font-semibold text-fg">{title}</p>
        {description ? <p className="mt-1 text-sm text-muted">{description}</p> : null}
      </div>
      {action}
    </div>
  );
}

export function ErrorState({
  message,
  onRetry,
  className,
}: {
  message: string;
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-3 rounded-xl border border-danger/30 bg-danger/10 px-6 py-10 text-center',
        className,
      )}
      role="alert"
    >
      <AlertTriangle className="h-6 w-6 text-danger" aria-hidden />
      <p className="text-sm text-fg">{message}</p>
      {onRetry ? (
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}

export function Separator({
  className,
  ...props
}: SeparatorPrimitive.SeparatorProps) {
  return (
    <SeparatorPrimitive.Root
      className={cn('h-px shrink-0 bg-line', className)}
      {...props}
    />
  );
}