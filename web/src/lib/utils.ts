import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Tailwind 클래스 병합 헬퍼 — clsx로 조건부 클래스를 조합하고
 * tailwind-merge로 충돌하는 유틸리티 클래스를 마지막 값으로 정리한다.
 * 모든 ui 컴포넌트가 variant × 사용자 클래스 병합에 사용한다.
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}