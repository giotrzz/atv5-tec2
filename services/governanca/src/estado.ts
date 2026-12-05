import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Estado desejado do sistema: a governança o publica; cada serviço converge para ele. */
export interface EstadoDesejado {
  estrategia: 'padrao' | 'rapida';
  cacheTtlSegundos: number;
  cacheMaxEntradas: number;
  amostragemTracing: number;
  nivelLog: string;
  /** Monotônica; só muda quando o estado muda (reenvios periódicos mantêm a versão). */
  versao: number;
}

export class GerenciadorEstado {
  atual: EstadoDesejado;

  constructor(
    inicial: EstadoDesejado,
    private readonly agora: () => number = () => Date.now(),
    private readonly persistir?: (estado: EstadoDesejado) => void,
  ) {
    this.atual = { ...inicial };
  }

  alterar(parcial: Partial<Omit<EstadoDesejado, 'versao'>>): EstadoDesejado {
    this.atual = { ...this.atual, ...parcial, versao: Math.max(this.atual.versao + 1, this.agora()) };
    this.persistir?.(this.atual);
    return this.atual;
  }

  /** Carrega do disco (sobrevive a reinícios do container); usa o estado padrão se não houver arquivo. */
  static carregar(arquivo: string, padrao: Omit<EstadoDesejado, 'versao'>, agora: () => number = () => Date.now()): GerenciadorEstado {
    const persistir = (estado: EstadoDesejado) => {
      try {
        mkdirSync(dirname(arquivo), { recursive: true });
        writeFileSync(arquivo, JSON.stringify(estado, null, 2));
      } catch { /* sem volume gravável: segue em memória */ }
    };
    let inicial: EstadoDesejado = { ...padrao, versao: 0 };
    try {
      inicial = { ...inicial, ...(JSON.parse(readFileSync(arquivo, 'utf-8')) as Partial<EstadoDesejado>) };
    } catch { /* primeiro boot */ }
    return new GerenciadorEstado(inicial, agora, persistir);
  }
}
