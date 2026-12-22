export const TARGETS: Record<string, { pkg: string; also?: string[]; dockerfile: string }>;
export function imagePaths(target: string): string[];
export function imageKey(target: string): string;
