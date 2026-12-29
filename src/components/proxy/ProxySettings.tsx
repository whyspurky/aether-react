import { useStore } from '@store/store';
import { BypassHero } from './BypassHero';
import { BuiltinBypassForm } from './BuiltinBypassForm';
import { ConnectionDiagnostics } from './ConnectionDiagnostics';
import { CustomProxyForm } from './CustomProxyForm';
import { ProxyModeSelector } from './ProxyModeSelector';
import { ZapretForm } from './ZapretForm';
import { useBypassStatus } from './useBypassStatus';

export function ProxySettings() {
  const mode = useStore((s) => s.proxy.mode);
  const custom = useStore((s) => s.proxy.custom);
  const zapret = useStore((s) => s.proxy.zapret);

  const setProxyMode = useStore((s) => s.setProxyMode);
  const setCustomProxy = useStore((s) => s.setCustomProxy);
  const setZapretBatPath = useStore((s) => s.setZapretBatPath);
  const setZapretStatus = useStore((s) => s.setZapretStatus);

  const { status, error, busy, refresh } = useBypassStatus(mode === 'builtin');
  const toggleBuiltin = () => setProxyMode(mode === 'builtin' ? 'off' : 'builtin');

  return (
    <div className="space-y-4">
      <BypassHero
        mode={mode}
        status={status}
        error={error}
        busy={busy}
        onRefresh={() => void refresh()}
        onToggleBuiltin={toggleBuiltin}
      />

      <ProxyModeSelector
        mode={mode}
        status={status}
        zapretRunning={zapret.status === 'running'}
        customReady={Boolean(custom.host.trim() && custom.port > 0)}
        onChange={setProxyMode}
      >
        {mode === 'builtin' && <BuiltinBypassForm status={status} />}
        {mode === 'custom' && <CustomProxyForm config={custom} onChange={setCustomProxy} />}
        {mode === 'zapret' && (
          <ZapretForm
            batPath={zapret.batPath}
            folder={zapret.folder}
            status={zapret.status}
            onChangeBatPath={setZapretBatPath}
            onStatusChange={setZapretStatus}
          />
        )}
      </ProxyModeSelector>

      <ConnectionDiagnostics />
    </div>
  );
}
