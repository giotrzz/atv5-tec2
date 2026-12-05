import type { Logger } from 'pino';
import { Contexto, Regra } from './contexto.js';

export interface ResultadoAvaliacao { regra: string; resultado: 'ok' | 'erro' }

/** Executa as regras em sequência a cada ciclo; o erro de uma regra nunca interrompe as demais. */
export class Motor {
  constructor(
    private readonly ctx: Contexto,
    private readonly regras: Regra[],
    private readonly logger: Logger,
    private readonly aoAvaliar: (r: ResultadoAvaliacao) => void = () => {},
  ) {}

  async executarCiclo(): Promise<void> {
    for (const regra of this.regras) {
      try {
        await regra.avaliar(this.ctx);
        this.aoAvaliar({ regra: regra.nome, resultado: 'ok' });
      } catch (erro) {
        this.aoAvaliar({ regra: regra.nome, resultado: 'erro' });
        this.logger.error({ regra: regra.nome, erro: erro instanceof Error ? erro.message : String(erro) }, 'falha ao avaliar regra');
      }
    }
  }
}
