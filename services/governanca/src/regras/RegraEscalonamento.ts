import { Contexto, Regra } from '../contexto.js';
import { Config } from '../config.js';
import { CondicaoSustentada } from './CondicaoSustentada.js';

/**
 * Ação 3 — escalonamento horizontal via API do Docker. CPU = média, entre as instâncias do serviço,
 * de rate(process_cpu_seconds_total) em % de um núcleo.
 *  - > 70% por 10 min: inicia uma réplica (até o máximo configurado) na rede cinebridge-net;
 *  - < 30% por 10 min: encerra uma réplica extra (nunca o container original do compose).
 */
export class RegraEscalonamento implements Regra {
  readonly nome = 'escalonamento-horizontal';
  private readonly altas = new Map<string, CondicaoSustentada>();
  private readonly baixas = new Map<string, CondicaoSustentada>();

  constructor(private readonly cfg: Config['escala']) {}

  private condicao(mapa: Map<string, CondicaoSustentada>, servico: string, duracaoMs: number): CondicaoSustentada {
    let c = mapa.get(servico);
    if (!c) { c = new CondicaoSustentada(duracaoMs); mapa.set(servico, c); }
    return c;
  }

  async avaliar(ctx: Contexto): Promise<void> {
    for (const servico of this.cfg.servicos) {
      try {
        await this.avaliarServico(ctx, servico);
      } catch (erro) {
        // Falha num serviço (ex.: container base inexistente) não impede a avaliação dos demais.
        ctx.registrarAcao(this.nome, 'falha', `${servico}: ${erro instanceof Error ? erro.message : String(erro)}`);
      }
    }
  }

  private async avaliarServico(ctx: Contexto, servico: string): Promise<void> {
    const agora = ctx.agora();
    const replicas = await ctx.docker.listarReplicas(servico);
    ctx.telemetria.aoMedirReplicas(servico, replicas.length);

    const cpu = await ctx.prom.valor(`avg(rate(process_cpu_seconds_total{job="${servico}"}[${this.cfg.janelaRate}])) * 100`);
    const alta = this.condicao(this.altas, servico, this.cfg.sustentadaAltaMs);
    const baixa = this.condicao(this.baixas, servico, this.cfg.sustentadaBaixaMs);
    const altaSustentada = alta.atualizar(cpu === undefined ? undefined : cpu > this.cfg.cpuAltoPct, agora);
    const baixaSustentada = baixa.atualizar(cpu === undefined ? undefined : cpu < this.cfg.cpuBaixoPct, agora);
    if (cpu === undefined) return;

    if (altaSustentada) {
      alta.reiniciar();
      if (replicas.length + 1 >= this.cfg.maxReplicas) {
        ctx.registrarAcao(this.nome, 'limite-de-replicas', `${servico}: CPU ${cpu.toFixed(1)}% mas o máximo de ${this.cfg.maxReplicas} instâncias foi atingido`, { metricas: { cpuPct: cpu } });
        return;
      }
      const nova = await ctx.docker.criarReplica(servico);
      ctx.telemetria.aoMedirReplicas(servico, replicas.length + 1);
      ctx.registrarAcao(this.nome, 'iniciar-replica', `${servico}: CPU média ${cpu.toFixed(1)}% > ${this.cfg.cpuAltoPct}%`,
        { depois: { container: nova.nome, instancias: replicas.length + 2 }, metricas: { cpuPct: cpu } });
    } else if (baixaSustentada && replicas.length > 0) {
      baixa.reiniciar();
      const alvo = [...replicas].sort((a, b) => b.criadoEm - a.criadoEm)[0]!;
      await ctx.docker.removerReplica(alvo.id);
      ctx.telemetria.aoMedirReplicas(servico, replicas.length - 1);
      ctx.registrarAcao(this.nome, 'encerrar-replica', `${servico}: CPU média ${cpu.toFixed(1)}% < ${this.cfg.cpuBaixoPct}%`,
        { antes: { container: alvo.nome, instancias: replicas.length + 1 }, depois: { instancias: replicas.length }, metricas: { cpuPct: cpu } });
    }
  }
}
