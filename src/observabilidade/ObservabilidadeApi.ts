import type { Gauge } from 'prom-client';
import { SistemaRecomendacao } from '../observers/SistemaRecomendacao.js';
import { PilhaDecoradores } from '../decorators/PilhaDecoradores.js';
import { RecomendadorInstrumentado } from './RecomendadorInstrumentado.js';
import { Observabilidade, ConfiguracaoComum, AmostradorAjustavel, ComandoConfiguracao, registrarMetricasConfiguracao } from './nucleo.js';

const BUCKETS_ALGORITMO = [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10];

/**
 * Liga o sistema de recomendação ao stack de observabilidade (ATV5):
 *  - métricas de domínio (tempo por algoritmo, volume, cobertura, nota média, acertos de cache);
 *  - gauges do estado de configuração (permitem correlacionar mudanças com desempenho);
 *  - aplicação dos comandos publicados pelo cinebridge-governanca.
 */
export class ObservabilidadeApi {
  private readonly comum: ConfiguracaoComum;
  private estrategiaAtiva: 'padrao' | 'rapida' = 'padrao';

  constructor(
    readonly obs: Observabilidade,
    private readonly sistema: SistemaRecomendacao,
    private readonly pilha?: PilhaDecoradores,
    amostrador?: AmostradorAjustavel,
  ) {
    this.comum = new ConfiguracaoComum(obs.logger, amostrador);

    const duracao = obs.histograma('cinebridge_recomendacao_duracao_segundos', 'Tempo de execução de cada algoritmo de recomendação', ['algoritmo'], BUCKETS_ALGORITMO);
    const total = obs.contador('cinebridge_recomendacoes_total', 'Recomendações de equipe geradas', ['genero', 'algoritmo']);
    const cobertura = obs.histograma('cinebridge_recomendacao_cobertura_ratio', 'Fração dos papéis obrigatórios preenchidos (proxy de qualidade)', ['algoritmo'], [0, 0.25, 0.5, 0.75, 1]);
    const nota = obs.histograma('cinebridge_recomendacao_nota_media', 'Nota média das avaliações dos profissionais escolhidos (proxy de precisão)', ['algoritmo'], [0, 1, 2, 3, 4, 5]);
    const cache = obs.contador('cinebridge_cache_acessos_total', 'Consultas ao cache de recomendações', ['resultado']);

    sistema.definirInstrumentacao((estrategia) => new RecomendadorInstrumentado(estrategia, (algoritmo, segundos) => duracao.observe({ algoritmo }, segundos)));
    pilha?.definirAoAcessarCache((acerto) => cache.inc({ resultado: acerto ? 'hit' : 'miss' }));

    sistema.definirAoRecomendar(({ algoritmo, projeto, equipe }) => {
      total.inc({ genero: projeto.genero.trim().toLowerCase(), algoritmo });
      const obrigatorios = projeto.papeisObrigatorios.length;
      cobertura.observe({ algoritmo }, obrigatorios === 0 ? 1 : Math.min(1, equipe.membros.length / obrigatorios));
      const notas = equipe.membros.flatMap((m) => m.profissional.avaliacoes.map((a) => a.nota));
      if (notas.length > 0) nota.observe({ algoritmo }, notas.reduce((a, b) => a + b, 0) / notas.length);
    });

    const gauge = (nome: string, ajuda: string, valor: () => number) =>
      obs.medidor(nome, ajuda, [], (g: Gauge<string>) => { g.set(valor()); });
    gauge('cinebridge_config_modo_rapido', '1 quando a governança trocou para a estratégia rápida (RegrasOrcamento)', () => (sistema.modoRapido ? 1 : 0));
    gauge('cinebridge_config_cache_ttl_segundos', 'TTL atual do cache de recomendações', () => (pilha?.ttlAtualMs ?? 0) / 1000);
    gauge('cinebridge_config_cache_max_entradas', 'Tamanho máximo atual do cache de recomendações', () => pilha?.maximoEntradasAtual ?? 0);
    registrarMetricasConfiguracao(obs, this.comum);
  }

  get estrategia(): 'padrao' | 'rapida' { return this.estrategiaAtiva; }

  /** Aplica o estado desejado enviado pela governança. Idempotente. */
  aplicarComando(cmd: ComandoConfiguracao): boolean {
    if (!this.comum.aplicar(cmd)) return false;
    const c = cmd.configuracao;
    const log = this.obs.logger;

    if (c.estrategia && c.estrategia !== this.estrategiaAtiva) {
      log.warn({ de: this.estrategiaAtiva, para: c.estrategia, motivo: cmd.motivo }, 'estratégia de recomendação alterada pela governança');
      this.estrategiaAtiva = c.estrategia;
      this.sistema.definirModoRapido(c.estrategia === 'rapida');
    }
    if (this.pilha) {
      if (typeof c.cacheTtlSegundos === 'number' && c.cacheTtlSegundos * 1000 !== this.pilha.ttlAtualMs) {
        log.warn({ de: this.pilha.ttlAtualMs / 1000, para: c.cacheTtlSegundos, motivo: cmd.motivo }, 'TTL do cache alterado pela governança');
        this.pilha.definirTtl(c.cacheTtlSegundos * 1000);
      }
      if (typeof c.cacheMaxEntradas === 'number' && c.cacheMaxEntradas !== this.pilha.maximoEntradasAtual) {
        log.warn({ de: this.pilha.maximoEntradasAtual, para: c.cacheMaxEntradas, motivo: cmd.motivo }, 'tamanho do cache alterado pela governança');
        this.pilha.definirMaximoEntradas(c.cacheMaxEntradas);
      }
    }
    return true;
  }
}
