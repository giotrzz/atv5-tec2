import { Contexto, Regra } from '../contexto.js';
import { CondicaoSustentada } from './CondicaoSustentada.js';

/**
 * Ação 1 — alternância de estratégia: se a latência média do recomendador principal (qualquer algoritmo
 * que não seja o rápido) ficar acima do limite por tempo sustentado, o cinebridge-api passa a usar
 * RegrasOrcamento. Como o algoritmo principal deixa de receber tráfego (e de gerar amostras), após
 * `reverterAposMs` a governança volta ao principal para "sondar" se a latência se normalizou.
 */
export class RegraEstrategia implements Regra {
  readonly nome = 'troca-de-estrategia';
  private readonly latenciaAlta: CondicaoSustentada;
  private entrouRapidaEm?: number;

  constructor(private readonly ctxConfig: { limiteSegundos: number; sustentadaMs: number; janelaRate: string; reverterAposMs: number; algoritmoRapido: string }) {
    this.latenciaAlta = new CondicaoSustentada(ctxConfig.sustentadaMs);
  }

  consulta(): string {
    const { janelaRate: j, algoritmoRapido: r } = this.ctxConfig;
    return `sum(rate(cinebridge_recomendacao_duracao_segundos_sum{algoritmo!="${r}"}[${j}])) / sum(rate(cinebridge_recomendacao_duracao_segundos_count{algoritmo!="${r}"}[${j}]))`;
  }

  async avaliar(ctx: Contexto): Promise<void> {
    const agora = ctx.agora();

    if (ctx.estado.atual.estrategia === 'rapida') {
      this.entrouRapidaEm ??= agora; // após reinício da governança, a contagem recomeça
      if (agora - this.entrouRapidaEm >= this.ctxConfig.reverterAposMs) {
        await ctx.mudarEstado(this.nome, 'retorno-ao-recomendador-principal',
          `${Math.round((agora - this.entrouRapidaEm) / 1000)}s em estratégia rápida; sondando se a latência normalizou`,
          { estrategia: 'padrao' });
        this.entrouRapidaEm = undefined;
        this.latenciaAlta.reiniciar();
      }
      return;
    }
    this.entrouRapidaEm = undefined;

    const latencia = await ctx.prom.valor(this.consulta());
    const sustentada = this.latenciaAlta.atualizar(latencia === undefined ? undefined : latencia > this.ctxConfig.limiteSegundos, agora);
    if (sustentada && latencia !== undefined) {
      await ctx.mudarEstado(this.nome, 'alternar-para-estrategia-rapida',
        `latência média do recomendador principal ${latencia.toFixed(3)}s > ${this.ctxConfig.limiteSegundos}s por ${Math.round(this.latenciaAlta.duracaoAtual(agora) / 1000)}s`,
        { estrategia: 'rapida' }, { latenciaSegundos: latencia });
      this.entrouRapidaEm = agora;
      this.latenciaAlta.reiniciar();
    }
  }
}
