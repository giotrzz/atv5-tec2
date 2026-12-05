import { appendFileSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logger } from 'pino';

export interface RegistroAuditoria {
  timestamp: string;
  regra: string;
  acao: string;
  motivo: string;
  antes?: unknown;
  depois?: unknown;
  metricas?: Record<string, number | string | undefined>;
  versao?: number;
}

export interface Auditor {
  registrar(registro: Omit<RegistroAuditoria, 'timestamp'>): RegistroAuditoria;
}

/** Log de auditoria: stdout (JSON, vai para o Loki), arquivo JSONL no volume e memória (GET /auditoria). */
export class Auditoria implements Auditor {
  private recentes: RegistroAuditoria[] = [];

  constructor(private readonly logger: Logger, private readonly arquivo?: string, private readonly limite = 200) {
    if (arquivo) {
      try {
        mkdirSync(dirname(arquivo), { recursive: true });
        const linhas = readFileSync(arquivo, 'utf-8').split('\n').filter(Boolean).slice(-limite);
        this.recentes = linhas.map((l) => JSON.parse(l) as RegistroAuditoria);
      } catch { /* arquivo ainda não existe */ }
    }
  }

  registrar(registro: Omit<RegistroAuditoria, 'timestamp'>): RegistroAuditoria {
    const completo: RegistroAuditoria = { timestamp: new Date().toISOString(), ...registro };
    this.recentes.push(completo);
    if (this.recentes.length > this.limite) this.recentes.shift();
    // O campo auditoria=true é o que o Grafana usa para desenhar anotações nos painéis.
    this.logger.info({ auditoria: true, ...registro }, `[AUDITORIA] ${registro.regra}: ${registro.acao}`);
    if (this.arquivo) {
      try { appendFileSync(this.arquivo, JSON.stringify(completo) + '\n'); } catch { /* não derruba a governança */ }
    }
    return completo;
  }

  listar(): RegistroAuditoria[] {
    return [...this.recentes].reverse();
  }
}
