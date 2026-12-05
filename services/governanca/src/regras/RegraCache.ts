import { Contexto, Regra } from '../contexto.js';
import { Config } from '../config.js';

/**
 * Ação 2 — ajuste dinâmico do cache:
 *  - taxa de acerto < 30%: dobra o TTL e o tamanho (mais tempo/espaço para reaproveitar resultados);
 *  - taxa de acerto > 80%: reduz o TTL pela metade (evita servir dados desatualizados).
 * Só age com um mínimo de consultas na janela e respeita um intervalo entre ajustes (anti-oscilação).
 */
export class RegraCache implements Regra {
  readonly nome = 'ajuste-de-cache';
  private ultimaAcao?: number;

  constructor(private readonly cfg: Config['cache']) {}

  async avaliar(ctx: Contexto): Promise<void> {
    const { janela } = this.cfg;
    const total = await ctx.prom.valor(`sum(increase(cinebridge_cache_acessos_total[${janela}]))`);
    if (total === undefined || total < this.cfg.minAcessos) return;
    const hits = (await ctx.prom.valor(`sum(increase(cinebridge_cache_acessos_total{resultado="hit"}[${janela}]))`)) ?? 0;
    const taxa = hits / total;

    const agora = ctx.agora();
    if (this.ultimaAcao !== undefined && agora - this.ultimaAcao < this.cfg.cooldownMs) return;

    const { cacheTtlSegundos: ttl, cacheMaxEntradas: max } = ctx.estado.atual;
    const pct = (taxa * 100).toFixed(1);

    if (taxa < this.cfg.limiteBaixo) {
      const novoTtl = Math.min(ttl * 2, this.cfg.ttlMaxS);
      const novoMax = Math.min(max * 2, this.cfg.maxEntradasMax);
      if (novoTtl === ttl && novoMax === max) return;
      await ctx.mudarEstado(this.nome, 'ampliar-cache', `taxa de acerto ${pct}% < ${this.cfg.limiteBaixo * 100}%`,
        { cacheTtlSegundos: novoTtl, cacheMaxEntradas: novoMax }, { taxaAcerto: taxa, consultas: total });
      this.ultimaAcao = agora;
    } else if (taxa > this.cfg.limiteAlto) {
      const novoTtl = Math.max(Math.floor(ttl / 2), this.cfg.ttlMinS);
      if (novoTtl === ttl) return;
      await ctx.mudarEstado(this.nome, 'reduzir-ttl-do-cache', `taxa de acerto ${pct}% > ${this.cfg.limiteAlto * 100}%`,
        { cacheTtlSegundos: novoTtl }, { taxaAcerto: taxa, consultas: total });
      this.ultimaAcao = agora;
    }
  }
}
