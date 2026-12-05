import { RecomendacaoStrategy } from '../strategies/RecomendacaoStrategy.js';
import { CacheDecorator } from './CacheDecorator.js';
import { AuditoriaDecorator, RegistroAuditoria } from './AuditoriaDecorator.js';
import { CompressaoDecorator } from './CompressaoDecorator.js';
import { nomeDoAlgoritmo } from '../strategies/nomeAlgoritmo.js';

export type PoliticaDecorador = 'cache' | 'auditoria' | 'compressao';

export interface ConfiguracaoDecoradores {
  /** Ordem de aplicação, do mais interno ao mais externo (ex.: cache -> auditoria -> compressao). */
  pilha: PoliticaDecorador[];
  ttlMs?: number;
  maximoCandidatosPorPapel?: number;
  maximoEntradasCache?: number;
  aoAcessarCache?: (acerto: boolean) => void;
  aoRegistrarAuditoria?: (registro: RegistroAuditoria) => void;
}

const POLITICAS_VALIDAS: PoliticaDecorador[] = ['cache', 'auditoria', 'compressao'];

// Monta a pilha de decoradores em tempo de execução a partir de uma política de configuração.
// Mantém o estado compartilhado (cache e registros de auditoria) entre recomendações.
export class PilhaDecoradores {
  public readonly registrosAuditoria: RegistroAuditoria[] = [];
  private readonly armazenamentoCache = new Map<string, any>();

  // Parâmetros ajustáveis em tempo de execução pela governança (valem para as próximas recomendações).
  private ttlMs?: number;
  private maximoEntradasCache?: number;
  private aoAcessarCache?: (acerto: boolean) => void;

  constructor(private readonly configuracao: ConfiguracaoDecoradores) {
    this.ttlMs = configuracao.ttlMs;
    this.maximoEntradasCache = configuracao.maximoEntradasCache;
    this.aoAcessarCache = configuracao.aoAcessarCache;
  }

  get ttlAtualMs(): number { return this.ttlMs ?? 60_000; }
  get maximoEntradasAtual(): number { return this.maximoEntradasCache ?? 1000; }

  definirTtl(ms: number): void {
    if (!(ms > 0)) throw new Error('TTL do cache deve ser > 0.');
    this.ttlMs = ms;
  }

  definirMaximoEntradas(n: number): void {
    if (!(n >= 1)) throw new Error('Tamanho máximo do cache deve ser >= 1.');
    this.maximoEntradasCache = Math.floor(n);
  }

  definirAoAcessarCache(callback: ((acerto: boolean) => void) | undefined): void {
    this.aoAcessarCache = callback;
  }

  /** Ex.: "cache,auditoria,compressao" (útil para variável de ambiente). */
  static deTexto(texto: string, extras: Omit<ConfiguracaoDecoradores, 'pilha'> = {}): PilhaDecoradores {
    const itens = texto.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    for (const item of itens) {
      if (!POLITICAS_VALIDAS.includes(item as PoliticaDecorador)) {
        throw new Error(`Decorador desconhecido: "${item}". Válidos: ${POLITICAS_VALIDAS.join(', ')}.`);
      }
    }
    return new PilhaDecoradores({ ...extras, pilha: itens as PoliticaDecorador[] });
  }

  aplicar(base: RecomendacaoStrategy): RecomendacaoStrategy {
    let atual = base;
    for (const politica of this.configuracao.pilha) {
      switch (politica) {
        case 'cache':
          atual = new CacheDecorator(atual, {
            ttlMs: this.ttlMs,
            armazenamento: this.armazenamentoCache,
            // Escopo = algoritmo real: trocar de estratégia nunca devolve resultado de outra.
            escopo: nomeDoAlgoritmo(base),
            maximoEntradas: this.maximoEntradasCache,
            aoAcessar: this.aoAcessarCache,
          });
          break;
        case 'auditoria':
          atual = new AuditoriaDecorator(atual, {
            registros: this.registrosAuditoria,
            aoRegistrar: this.configuracao.aoRegistrarAuditoria,
          });
          break;
        case 'compressao':
          atual = new CompressaoDecorator(atual, this.configuracao.maximoCandidatosPorPapel);
          break;
      }
    }
    return atual;
  }
}
