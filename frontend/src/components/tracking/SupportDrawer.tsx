import { useState } from 'react';
import { Bot, Send, Sparkles, Wrench } from 'lucide-react';
import { api } from '../../lib/api';
import type { DelayClassification, SupportAskResponse } from '../../types/api';
import { cn } from '../../lib/utils';
import { Badge, Button } from '../ui/primitives';

interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  meta?: SupportAskResponse;
}

const DELAY_TONE: Record<DelayClassification, 'emerald' | 'amber' | 'rose' | 'cyan'> = {
  ON_TIME: 'emerald',
  PAYMENT_PENDING: 'amber',
  KITCHEN_PREP_DELAY: 'amber',
  NO_RIDERS_AVAILABLE: 'rose',
  DISPATCH_TIMEOUT_CASCADE: 'amber',
  RIDER_OFFLINE: 'rose',
  TRANSIT_DELAY: 'cyan',
};

const QUICK_PROMPTS = [
  'Where is my order?',
  'Why is it late?',
  'Is my rider online?',
];

export function SupportDrawer({
  adminToken,
  orderId,
}: {
  adminToken: string | null;
  orderId: string | null;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);

  const ask = async (question: string) => {
    if (!orderId || !adminToken || !question.trim()) return;
    const q = question.trim();
    setInput('');
    setMessages((prev) => [...prev, { role: 'user', text: q }]);
    setLoading(true);
    try {
      const res = await api.askSupport(adminToken, orderId, q);
      setMessages((prev) => [...prev, { role: 'assistant', text: res.answer, meta: res }]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: err instanceof Error ? err.message : 'Unable to reach AI Support service',
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="glass-panel rounded-2xl flex flex-col h-full overflow-hidden">
      <div className="px-4 py-3 border-b border-white/[0.08] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="h-7 w-7 rounded-lg bg-[#FF3B5C]/15 border border-[#FF3B5C]/30 flex items-center justify-center">
            <Bot className="h-4 w-4 text-[#FF3B5C]" />
          </div>
          <div>
            <div className="text-xs font-semibold text-white flex items-center gap-1.5">
              AI Support Agent
              <Sparkles className="h-3 w-3 text-amber-400" />
            </div>
            <div className="text-[10px] font-mono text-slate-400">
              Grounded tool-calling (Postgres + Redis)
            </div>
          </div>
        </div>
      </div>

      {/* Quick Prompts */}
      <div className="px-3 pt-2.5 pb-1.5 flex flex-wrap gap-1.5 border-b border-white/[0.05]">
        {QUICK_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            disabled={!orderId || loading}
            onClick={() => ask(prompt)}
            className="text-[11px] px-2.5 py-1 rounded-full bg-white/[0.05] hover:bg-white/[0.11] border border-white/10 text-slate-300 hover:text-white transition-colors disabled:opacity-40"
          >
            {prompt}
          </button>
        ))}
      </div>

      {/* Messages */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3 min-h-[180px]">
        {messages.length === 0 && (
          <div className="h-full flex flex-col items-center justify-center text-center px-4 text-slate-400">
            <Bot className="h-8 w-8 mb-2 opacity-30" />
            <p className="text-xs text-slate-300 font-medium">Ask anything about this delivery</p>
            <p className="text-[11px] mt-1">
              Every answer executes live DB & Redis tools — zero hallucinated order statuses.
            </p>
          </div>
        )}

        {messages.map((m, idx) => (
          <div
            key={idx}
            className={cn(
              'flex flex-col gap-1.5',
              m.role === 'user' ? 'items-end' : 'items-start',
            )}
          >
            <div
              className={cn(
                'max-w-[92%] rounded-xl px-3 py-2 text-xs leading-relaxed',
                m.role === 'user'
                  ? 'bg-[#FF3B5C] text-white'
                  : 'bg-white/[0.06] border border-white/10 text-slate-100',
              )}
            >
              {m.text}
            </div>

            {m.meta && (
              <div className="flex flex-wrap items-center gap-1.5 px-1">
                <Badge tone={DELAY_TONE[m.meta.delay_classification] ?? 'cyan'}>
                  {m.meta.delay_classification}
                </Badge>
                <Badge tone="neutral">STATUS: {m.meta.grounded_status}</Badge>
                {m.meta.tools_called.map((t) => (
                  <span
                    key={t}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-cyan-500/10 border border-cyan-500/20 text-[9px] font-mono text-cyan-300"
                  >
                    <Wrench className="h-2.5 w-2.5" />
                    {t}()
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}

        {loading && (
          <div className="flex items-center gap-2 text-xs text-slate-400 px-2">
            <span className="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-bounce" />
            <span className="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-bounce [animation-delay:120ms]" />
            <span className="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-bounce [animation-delay:240ms]" />
            <span className="font-mono text-[10px]">Calling live tools...</span>
          </div>
        )}
      </div>

      {/* Input */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          ask(input);
        }}
        className="p-2.5 border-t border-white/[0.08] flex items-center gap-2"
      >
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={!orderId || loading}
          placeholder={orderId ? 'Ask AI Support...' : 'Select an order first'}
          className="flex-1 bg-white/[0.05] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-[#FF3B5C]/60"
        />
        <Button size="sm" type="submit" disabled={!orderId || !input.trim() || loading}>
          <Send className="h-3.5 w-3.5" />
        </Button>
      </form>
    </div>
  );
}
