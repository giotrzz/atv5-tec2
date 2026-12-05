import { Config } from './config.js';
import { GerenciadorEstado, EstadoDesejado } from './estado.js';
import { Auditor } from './auditoria.js';

export interface ConsultaPrometheus {
  /** Valor escalar da primeira série; undefined se não há dados (ou NaN). Lança em erro de comunicação. */
  valor(promql: string): Promise<number | undefined>;
}

export interface ReplicaInfo { id: string; nome: string; criadoEm: number }

export interface ClienteDocker {
  /** Réplicas criadas pela governança (não inclui o container original do compose). */
  listarReplicas(servico: string): Promise<ReplicaInfo[]>;
  criarReplica(servico: string): Promise<ReplicaInfo>;
  removerReplica(id: string): Promise<void>;
}

export interface Telemetria {
  aoAgir(regra: string, acao: string): void;
  aoMedirReplicas(servico: string, extras: number): void;
  aoMedirVolume(volume: string, bytes: number): void;
}

export const telemetriaNula: Telemetria = { aoAgir() {}, aoMedirReplicas() {}, aoMedirVolume() {} };

export interface DependenciasContexto {
  config: Config;
  prom: ConsultaPrometheus;
  docker: ClienteDocker;
  estado: GerenciadorEstado;
  auditoria: Auditor;
  telemetria?: Telemetria;
  agora?: () => number;
  /** Publica o estado desejado atual no RabbitMQ. */
  publicarEstado: (motivo: string) => Promise<void>;
}

/** Tudo de que as regras precisam; injetável para teste. */
export class Contexto {
  readonly config: Config;
  readonly prom: ConsultaPrometheus;
  readonly docker: ClienteDocker;
  readonly estado: GerenciadorEstado;
  readonly telemetria: Telemetria;
  private readonly auditoria: Auditor;
  private readonly relogio: () => number;
  private readonly publicar: (motivo: string) => Promise<void>;

  constructor(deps: DependenciasContexto) {
    this.config = deps.config;
    this.prom = deps.prom;
    this.docker = deps.docker;
    this.estado = deps.estado;
    this.auditoria = deps.auditoria;
    this.telemetria = deps.telemetria ?? telemetriaNula;
    this.relogio = deps.agora ?? (() => Date.now());
    this.publicar = deps.publicarEstado;
  }

  agora(): number { return this.relogio(); }

  /** Altera o estado desejado, publica no RabbitMQ e registra na auditoria. */
  async mudarEstado(
    regra: string,
    acao: string,
    motivo: string,
    parcial: Partial<Omit<EstadoDesejado, 'versao'>>,
    metricas?: Record<string, number | string | undefined>,
  ): Promise<void> {
    const antes: Record<string, unknown> = {};
    for (const chave of Object.keys(parcial) as (keyof typeof parcial)[]) antes[chave] = this.estado.atual[chave];
    const novo = this.estado.alterar(parcial);
    await this.publicar(`${regra}: ${acao}`);
    this.auditoria.registrar({ regra, acao, motivo, antes, depois: parcial, metricas, versao: novo.versao });
    this.telemetria.aoAgir(regra, acao);
  }

  /** Registra uma ação que não altera o estado desejado (ex.: iniciar/encerrar container). */
  registrarAcao(regra: string, acao: string, motivo: string, detalhes?: { antes?: unknown; depois?: unknown; metricas?: Record<string, number | string | undefined> }): void {
    this.auditoria.registrar({ regra, acao, motivo, ...detalhes });
    this.telemetria.aoAgir(regra, acao);
  }
}

export interface Regra {
  readonly nome: string;
  avaliar(ctx: Contexto): Promise<void>;
}
