import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace-base';
import type { Sampler, SamplingResult } from '@opentelemetry/sdk-trace-base';
import type { Attributes, Context, Link, SpanKind } from '@opentelemetry/api';

const criar = (taxa: number): Sampler => new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(taxa) });

/**
 * Amostrador cuja taxa pode ser alterada em tempo de execução (governança reduz a taxa quando o
 * volume de traces cresce demais). Spans filhos seguem a decisão do pai (ParentBased).
 */
export class AmostradorDinamico implements Sampler {
  private delegado: Sampler;
  private taxaAtual: number;

  constructor(taxa = 1) {
    this.taxaAtual = Math.min(1, Math.max(0, taxa));
    this.delegado = criar(this.taxaAtual);
  }

  get taxa(): number { return this.taxaAtual; }

  definirTaxa(taxa: number): void {
    this.taxaAtual = Math.min(1, Math.max(0, taxa));
    this.delegado = criar(this.taxaAtual);
  }

  shouldSample(contexto: Context, traceId: string, nome: string, tipo: SpanKind, atributos: Attributes, links: Link[]): SamplingResult {
    return this.delegado.shouldSample(contexto, traceId, nome, tipo, atributos, links);
  }

  toString(): string { return `AmostradorDinamico{taxa=${this.taxaAtual}}`; }
}

/**
 * Inicia o SDK do OpenTelemetry (exporta spans via OTLP/HTTP para o Jaeger).
 * Sem OTEL_EXPORTER_OTLP_ENDPOINT o tracing fica desligado e a aplicação roda normalmente.
 */
export function iniciarTracing(servico: string, endpoint: string | undefined = process.env.OTEL_EXPORTER_OTLP_ENDPOINT): AmostradorDinamico {
  const amostrador = new AmostradorDinamico(Number(process.env.OTEL_AMOSTRAGEM ?? 1));
  if (!endpoint) return amostrador;

  const sdk = new NodeSDK({
    serviceName: servico,
    traceExporter: new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` }),
    sampler: amostrador,
    instrumentations: [],
  });
  sdk.start();
  process.once('SIGTERM', () => { void sdk.shutdown().catch(() => undefined).finally(() => process.exit(0)); });
  return amostrador;
}
