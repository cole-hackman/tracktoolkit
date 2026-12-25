import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * A track length in milliseconds as m:ss. With `emptyText`, a missing or zero
 * duration renders as that text instead.
 */
export function formatDuration(ms: number): string;
export function formatDuration(ms: number | null | undefined, emptyText: string): string;
export function formatDuration(ms?: number | null, emptyText?: string): string {
  if (emptyText !== undefined && !ms) return emptyText;
  const value = ms as number;
  const minutes = Math.floor(value / 60000);
  const seconds = Math.floor((value % 60000) / 1000);
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}
