import { invokeCmdStrict } from './client';

export type NetDiagStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface NetDiagStep {
  id: 'dns' | 'proxy' | 'api' | 'client_id' | 'stream';
  label: string;
  status: NetDiagStatus;
  detail: string;
  time_ms: number;
}

export interface NetDiagReport {
  at_ms: number;
  verdict_status: 'ok' | 'warn' | 'fail';
  verdict: string;
  route: string;
  steps: NetDiagStep[];
}

export const diagnosticsApi = {
  netDiagnostics: () => invokeCmdStrict<NetDiagReport>('net_diagnostics'),
};
