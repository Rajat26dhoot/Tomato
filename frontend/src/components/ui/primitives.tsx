import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';
import { cn } from '../../lib/utils';

export function Button({
  className,
  variant = 'primary',
  size = 'md',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'emerald' | 'amber' | 'cyan';
  size?: 'xs' | 'sm' | 'md' | 'lg';
}) {
  const variants = {
    primary:
      'bg-[#FF3B5C] hover:bg-[#ff516e] text-white shadow-[0_0_20px_rgba(255,59,92,0.3)] border border-[#FF3B5C]/40',
    secondary:
      'bg-white/[0.06] hover:bg-white/[0.11] text-slate-100 border border-white/10',
    ghost: 'bg-transparent hover:bg-white/[0.07] text-slate-300 hover:text-white border border-transparent',
    danger: 'bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30',
    emerald: 'bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/35',
    amber: 'bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border border-amber-500/35',
    cyan: 'bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-300 border border-cyan-500/35',
  };

  const sizes = {
    xs: 'px-2.5 py-1 text-[11px] rounded-md gap-1.5',
    sm: 'px-3 py-1.5 text-xs rounded-lg gap-1.5',
    md: 'px-3.5 py-2 text-sm rounded-lg gap-2',
    lg: 'px-5 py-2.5 text-sm rounded-xl gap-2',
  };

  return (
    <button
      className={cn(
        'inline-flex items-center justify-center font-medium transition-all duration-150 disabled:opacity-45 disabled:cursor-not-allowed active:scale-[0.98]',
        variants[variant],
        sizes[size],
        className,
      )}
      {...props}
    />
  );
}

export function Badge({
  children,
  className,
  tone = 'neutral',
}: {
  children: ReactNode;
  className?: string;
  tone?: 'neutral' | 'tomato' | 'emerald' | 'amber' | 'cyan' | 'purple' | 'rose';
}) {
  const tones = {
    neutral: 'bg-white/[0.06] text-slate-300 border-white/10',
    tomato: 'bg-[#FF3B5C]/15 text-[#FF7A91] border-[#FF3B5C]/30',
    emerald: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    amber: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    cyan: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30',
    purple: 'bg-violet-500/15 text-violet-300 border-violet-500/30',
    rose: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  };

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider font-mono whitespace-nowrap',
        tones[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Card({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('glass-panel rounded-2xl', className)} {...props} />;
}
