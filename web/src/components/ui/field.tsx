import { forwardRef, type InputHTMLAttributes, type LabelHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import * as LabelPrimitive from '@radix-ui/react-label';
import { cn } from '../../lib/utils';

/**
 * 폼 프리미티브 — Input / Textarea / Label.
 * 포커스 링은 primary 토큰, placeholder는 muted. 에러 상태는
 * aria-invalid + danger 보더로 컴포지션에서 부여한다.
 */
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  function Input({ className, ...props }, ref) {
    return (
      <input
        ref={ref}
        className={cn(
          'h-10 w-full rounded-lg border border-line bg-surface px-3 text-sm text-fg',
          'placeholder:text-muted transition-colors',
          'focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-0',
          'aria-[invalid=true]:border-danger aria-[invalid=true]:ring-danger/30',
          'disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
        {...props}
      />
    );
  },
);

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function Textarea({ className, ...props }, ref) {
    return (
      <textarea
        ref={ref}
        className={cn(
          'w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-fg',
          'placeholder:text-muted transition-colors min-h-20',
          'focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40',
          'aria-[invalid=true]:border-danger aria-[invalid=true]:ring-danger/30',
          'disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
        {...props}
      />
    );
  },
);

export const Label = forwardRef<
  HTMLLabelElement,
  LabelHTMLAttributes<HTMLLabelElement>
>(function Label({ className, ...props }, ref) {
  return (
    <LabelPrimitive.Root
      ref={ref}
      className={cn('text-sm font-medium text-fg', className)}
      {...props}
    />
  );
});