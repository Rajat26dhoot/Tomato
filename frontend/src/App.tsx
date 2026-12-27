import { useCallback, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { useOpsStream } from './hooks/useOpsStream';
import { TopNav, type WorkspaceView } from './components/layout/TopNav';
import { OpsCommandView } from './components/ops/OpsCommandView';
import { CustomerTrackingView } from './components/tracking/CustomerTrackingView';
import { SandboxView } from './components/sandbox/SandboxView';
import { AuditInspectorView } from './components/audit/AuditInspectorView';

interface Toast {
  id: number;
  message: string;
  tone: 'success' | 'warn' | 'error';
}

export default function App() {
  const [activeView, setActiveView] = useState<WorkspaceView>('ops');
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);

  const { adminToken, snapshot, simStatus, liveAudit, sseConnected, error, refresh } =
    useOpsStream();

  const pushToast = useCallback((message: string, tone: 'success' | 'warn' | 'error' = 'success') => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev, { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
  }, []);

  const handleInspectOrder = useCallback((orderId: string) => {
    setSelectedOrderId(orderId);
    setActiveView('tracking');
  }, []);

  return (
    <div className="h-screen w-screen bg-[#090D16] text-slate-100 overflow-hidden relative">
      <TopNav
        activeView={activeView}
        onChangeView={setActiveView}
        sseConnected={sseConnected}
        surgeIndex={snapshot?.kpis.surge_index ?? 1.0}
        onlineRiders={snapshot?.kpis.online_riders ?? 0}
        activeOrders={snapshot?.kpis.active_orders ?? 0}
      />

      {error && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl bg-amber-500/15 border border-amber-500/40 backdrop-blur-md text-xs font-mono text-amber-200 flex items-center gap-2 shadow-xl">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {activeView === 'ops' && (
        <OpsCommandView
          adminToken={adminToken}
          snapshot={snapshot}
          simStatus={simStatus}
          onRefresh={refresh}
          onInspectOrder={handleInspectOrder}
          onToast={pushToast}
        />
      )}

      {activeView === 'tracking' && (
        <CustomerTrackingView
          adminToken={adminToken}
          snapshot={snapshot}
          selectedOrderId={selectedOrderId}
          onSelectOrder={setSelectedOrderId}
        />
      )}

      {activeView === 'sandbox' && (
        <SandboxView
          adminToken={adminToken}
          snapshot={snapshot}
          onRefresh={refresh}
          onToast={pushToast}
        />
      )}

      {activeView === 'audit' && (
        <AuditInspectorView logs={liveAudit} kpis={snapshot?.kpis} />
      )}

      {/* Toast Stack */}
      <div className="fixed top-16 right-4 z-50 flex flex-col gap-2 pointer-events-none max-w-sm">
        <AnimatePresence>
          {toasts.map((t) => (
            <motion.div
              key={t.id}
              initial={{ opacity: 0, y: -10, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -10, scale: 0.96 }}
              className={`pointer-events-auto glass-panel rounded-xl px-3.5 py-2.5 text-xs flex items-center gap-2 shadow-2xl border ${
                t.tone === 'success'
                  ? 'border-emerald-500/40 text-emerald-200'
                  : t.tone === 'warn'
                    ? 'border-amber-500/40 text-amber-200'
                    : 'border-rose-500/40 text-rose-200'
              }`}
            >
              {t.tone === 'success' ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
              ) : t.tone === 'warn' ? (
                <Info className="h-4 w-4 shrink-0 text-amber-400" />
              ) : (
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
              )}
              <span>{t.message}</span>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
}
