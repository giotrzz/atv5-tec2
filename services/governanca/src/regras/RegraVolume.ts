import { Contexto, Regra } from '../contexto.js';
import { Config } from '../config.js';

/**
 * Ação 4 — controle do volume de logs e traces.
 * A rotação física é estática (json-file com max-size/max-file, retenção do Loki, TTL do Jaeger — ver
 * docker-compose.yml). Esta regra é a parte dinâmica: monitora o tamanho dos volumes do Loki e do Jaeger
 * e o ritmo de crescimento; sob pressão reduz a amostragem de traces (metade por passo, até o mínimo) e
 * eleva o nível de log para "warn" em todos os serviços; quando o volume normaliza, restaura.
 */
export class RegraVolume implements Regra {
  readonly nome = 'controle-de-volume';
  private amostras: { t: number; bytes: number }[] = [];
  private ultimaMedicao?: number;
  private ultimaAcao?: number;

  constructor(private readonly cfg: Config['volume'], private readonly medir: (diretorio: string) => Promise<number>) {}

  async avaliar(ctx: Contexto): Promise<void> {
    const agora = ctx.agora();
    if (this.ultimaMedicao !== undefined && agora - this.ultimaMedicao < this.cfg.intervaloMs) return;
    this.ultimaMedicao = agora;

    let total = 0;
    for (const [nome, dir] of Object.entries(this.cfg.diretorios)) {
      const bytes = await this.medir(dir);
      ctx.telemetria.aoMedirVolume(nome, bytes);
      total += bytes;
    }
    this.amostras.push({ t: agora, bytes: total });
    this.amostras = this.amostras.filter((a) => agora - a.t <= 3_600_000);

    const referencia = this.amostras[0]!;
    const decorridoH = (agora - referencia.t) / 3_600_000;
    const crescimento = agora - referencia.t >= 60_000 ? (total - referencia.bytes) / decorridoH : undefined;

    if (this.ultimaAcao !== undefined && agora - this.ultimaAcao < this.cfg.cooldownMs) return;

    const { amostragemTracing: taxa, nivelLog } = ctx.estado.atual;
    const mb = (b: number) => Math.round((b / 1024 / 1024) * 10) / 10;
    const pressao = total > this.cfg.limiteBytes || (crescimento !== undefined && crescimento > this.cfg.crescimentoMaxBytesPorHora);

    if (pressao) {
      const novaTaxa = Math.max(this.cfg.amostragemMin, Math.round((taxa / 2) * 1000) / 1000);
      if (novaTaxa === taxa && nivelLog === 'warn') return;
      await ctx.mudarEstado(this.nome, 'reduzir-volume-de-observabilidade',
        total > this.cfg.limiteBytes
          ? `volume ${mb(total)}MB acima do limite de ${mb(this.cfg.limiteBytes)}MB`
          : `crescimento de ${mb(crescimento ?? 0)}MB/h acima de ${mb(this.cfg.crescimentoMaxBytesPorHora)}MB/h`,
        { amostragemTracing: novaTaxa, nivelLog: 'warn' }, { volumeMB: mb(total), crescimentoMBPorHora: crescimento === undefined ? undefined : mb(crescimento) });
      this.ultimaAcao = agora;
    } else if (total < this.cfg.limiteBytes * this.cfg.restaurarAbaixoDe && (taxa < 1 || nivelLog !== 'info')) {
      await ctx.mudarEstado(this.nome, 'restaurar-observabilidade', `volume normalizado (${mb(total)}MB)`,
        { amostragemTracing: 1, nivelLog: 'info' }, { volumeMB: mb(total) });
      this.ultimaAcao = agora;
    }
  }
}
