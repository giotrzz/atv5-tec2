import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import type { Logger } from 'pino';
import { Registry, Counter, Gauge, Histogram, collectDefaultMetrics } from 'prom-client';
import { context, propagation, trace, SpanKind, SpanStatusCode, ROOT_CONTEXT } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import type { FastifyInstance } from 'fastify';
import type { Channel, ConsumeMessage } from 'amqplib';

// ---------------------------------------------------------------------------
// Correlação: o identificador viaja em AsyncLocalStorage, em cabeçalhos HTTP e em
// cabeçalhos de mensagens RabbitMQ (x-correlation-id), junto com o W3C traceparent.
// ---------------------------------------------------------------------------
interface ArmazemCorrelacao { correlationId: string }
const armazem = new AsyncLocalStorage<ArmazemCorrelacao>();

function idValido(span: Span | undefined): string | undefined {
  if (!span) return undefined;
  const sc = span.spanContext();
  return trace.isSpanContextValid(sc) ? sc.traceId : undefined;
}

export function correlacaoAtual(): string | undefined {
  return armazem.getStore()?.correlationId ?? idValido(trace.getActiveSpan());
}

export function comCorrelacao<T>(correlationId: string, fn: () => T): T {
  return armazem.run({ correlationId }, fn);
}

// ---------------------------------------------------------------------------
// Logs estruturados (JSON em stdout): timestamp, level, servico, correlationId, mensagem.
// ---------------------------------------------------------------------------
export function criarLogger(servico: string, nivel: string = process.env.LOG_LEVEL ?? 'info', destino?: pino.DestinationStream): Logger {
  return pino(
    {
      level: nivel,
      base: { servico },
      messageKey: 'mensagem',
      timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
      formatters: { level: (label: string) => ({ level: label }) },
      mixin() {
        const span = trace.getActiveSpan();
        const sc = span?.spanContext();
        const correlationId = correlacaoAtual();
        return {
          ...(correlationId ? { correlationId } : {}),
          ...(sc && trace.isSpanContextValid(sc) ? { traceId: sc.traceId, spanId: sc.spanId } : {}),
        };
      },
    },
    destino,
  );
}

// Logger usado por módulos de infraestrutura (rabbit.ts, db.ts) que não recebem a instância por parâmetro.
let padrao: Logger = criarLogger(process.env.SERVICO_NOME ?? 'cinebridge');
export function loggerPadrao(): Logger { return padrao; }
export function definirLoggerPadrao(logger: Logger): void { padrao = logger; }

// ---------------------------------------------------------------------------
// Configuração em tempo de execução (comandos publicados pelo cinebridge-governanca)
// ---------------------------------------------------------------------------
export const EXCHANGE_GOVERNANCA = 'cinebridge.governanca';

export interface ComandoConfiguracao {
  /** Estado desejado é reenviado periodicamente; a versão é constante enquanto o estado não muda. */
  versao: number;
  emitidoEm: string;
  motivo?: string;
  configuracao: {
    estrategia?: 'padrao' | 'rapida';
    cacheTtlSegundos?: number;
    cacheMaxEntradas?: number;
    amostragemTracing?: number;
    nivelLog?: string;
  };
}

export interface AmostradorAjustavel { definirTaxa(taxa: number): void; readonly taxa: number }

const NIVEIS_LOG = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

/** Parte da configuração comum a todos os serviços: nível de log e taxa de amostragem de traces. */
export class ConfiguracaoComum {
  versao = 0;
  constructor(private readonly logger: Logger, private readonly amostrador?: AmostradorAjustavel) {}

  get nivelLog(): string { return this.logger.level; }
  get amostragemTracing(): number { return this.amostrador?.taxa ?? 1; }

  /** Devolve false se o comando é mais antigo que o último aplicado. */
  aplicar(cmd: ComandoConfiguracao): boolean {
    if (cmd.versao < this.versao) return false;
    this.versao = cmd.versao;
    const c = cmd.configuracao;
    if (c.nivelLog && NIVEIS_LOG.includes(c.nivelLog) && c.nivelLog !== this.logger.level) {
      this.logger.warn({ de: this.logger.level, para: c.nivelLog, motivo: cmd.motivo }, 'nível de log alterado pela governança');
      this.logger.level = c.nivelLog;
    }
    if (typeof c.amostragemTracing === 'number' && this.amostrador && c.amostragemTracing !== this.amostrador.taxa) {
      this.logger.warn({ de: this.amostrador.taxa, para: c.amostragemTracing, motivo: cmd.motivo }, 'amostragem de tracing alterada pela governança');
      this.amostrador.definirTaxa(c.amostragemTracing);
    }
    return true;
  }
}

/** Cada instância cria uma fila exclusiva ligada às chaves "config.<servico>" e "config.todos". */
export async function consumirConfiguracao(
  canal: Channel,
  servico: string,
  logger: Logger,
  aplicar: (cmd: ComandoConfiguracao) => void,
): Promise<void> {
  await canal.assertExchange(EXCHANGE_GOVERNANCA, 'topic', { durable: true });
  const { queue } = await canal.assertQueue('', { exclusive: true, autoDelete: true });
  await canal.bindQueue(queue, EXCHANGE_GOVERNANCA, `config.${servico}`);
  await canal.bindQueue(queue, EXCHANGE_GOVERNANCA, 'config.todos');
  await canal.consume(queue, (msg) => {
    if (!msg) return;
    try {
      aplicar(JSON.parse(msg.content.toString('utf-8')) as ComandoConfiguracao);
    } catch (erro) {
      logger.error({ erro: erro instanceof Error ? erro.message : String(erro) }, 'comando de configuração inválido');
    } finally {
      canal.ack(msg);
    }
  });
}

// ---------------------------------------------------------------------------
// Métricas + tracing manual + hooks do Fastify
// ---------------------------------------------------------------------------
const BUCKETS_LATENCIA = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10];
const BUCKETS_BYTES = [100, 500, 1_000, 5_000, 10_000, 50_000, 100_000, 500_000, 1_000_000];

interface DadosRequisicao { inicio: bigint; span?: Span; correlationId: string }

export interface OpcoesObservabilidade {
  logger?: Logger;
  /** Registrar métricas padrão do Node (CPU, memória, heap, event loop). Padrão: true. */
  metricasPadrao?: boolean;
}

export class Observabilidade {
  readonly logger: Logger;
  readonly registro = new Registry();
  private readonly tracer = trace.getTracer('cinebridge');
  private readonly requisicoes: Counter<string>;
  private readonly duracao: Histogram<string>;
  private readonly tamanhoReq: Histogram<string>;
  private readonly tamanhoResp: Histogram<string>;
  private readonly mensagens: Counter<string>;
  private readonly mensagemDuracao: Histogram<string>;
  private readonly publicadas: Counter<string>;

  constructor(readonly servico: string, opcoes: OpcoesObservabilidade = {}) {
    this.logger = opcoes.logger ?? criarLogger(servico);
    definirLoggerPadrao(this.logger);
    this.registro.setDefaultLabels({ servico });
    if (opcoes.metricasPadrao !== false) collectDefaultMetrics({ register: this.registro });

    this.requisicoes = this.contador('http_requests_total', 'Requisições HTTP recebidas', ['method', 'route', 'status_code']);
    this.duracao = this.histograma('http_request_duration_seconds', 'Tempo de resposta HTTP', ['method', 'route', 'status_code'], BUCKETS_LATENCIA);
    this.tamanhoReq = this.histograma('http_request_size_bytes', 'Tamanho do payload recebido', ['method', 'route'], BUCKETS_BYTES);
    this.tamanhoResp = this.histograma('http_response_size_bytes', 'Tamanho do payload enviado', ['method', 'route'], BUCKETS_BYTES);
    this.mensagens = this.contador('cinebridge_mensagens_consumidas_total', 'Mensagens RabbitMQ consumidas', ['fila', 'resultado']);
    this.mensagemDuracao = this.histograma('cinebridge_mensagem_duracao_segundos', 'Tempo de processamento de mensagens', ['fila'], BUCKETS_LATENCIA);
    this.publicadas = this.contador('cinebridge_mensagens_publicadas_total', 'Mensagens RabbitMQ publicadas', ['fila']);
  }

  contador(nome: string, ajuda: string, labels: string[] = []): Counter<string> {
    return new Counter({ name: nome, help: ajuda, labelNames: labels, registers: [this.registro] });
  }

  histograma(nome: string, ajuda: string, labels: string[] = [], buckets?: number[]): Histogram<string> {
    return new Histogram({ name: nome, help: ajuda, labelNames: labels, buckets, registers: [this.registro] });
  }

  /** `coletar` roda a cada scrape (pode ser assíncrono, ex.: consulta ao banco). */
  medidor(nome: string, ajuda: string, labels: string[] = [], coletar?: (g: Gauge<string>) => void | Promise<void>): Gauge<string> {
    return new Gauge({
      name: nome,
      help: ajuda,
      labelNames: labels,
      registers: [this.registro],
      ...(coletar ? { async collect(this: Gauge<string>) { await coletar(this); } } : {}),
    });
  }

  // ---- HTTP -------------------------------------------------------------
  instrumentarFastify(app: FastifyInstance): void {
    const dados = new WeakMap<object, DadosRequisicao>();

    app.get('/metrics', async (_req, reply) => {
      reply.header('content-type', this.registro.contentType);
      return this.registro.metrics();
    });

    app.addHook('onRequest', (request, reply, done) => {
      const caminho = request.url.split('?')[0] ?? '';
      if (caminho === '/metrics') return done();

      const pai = propagation.extract(ROOT_CONTEXT, request.headers);
      let span: Span | undefined;
      let ctx = pai;
      if (caminho !== '/health') {
        span = this.tracer.startSpan(`${request.method} ${caminho}`, {
          kind: SpanKind.SERVER,
          attributes: { 'http.request.method': request.method, 'url.path': caminho },
        }, pai);
        ctx = trace.setSpan(pai, span);
      }
      const recebido = request.headers['x-correlation-id'];
      const correlationId = (typeof recebido === 'string' && recebido) || idValido(span) || randomUUID();
      dados.set(request.raw, { inicio: process.hrtime.bigint(), span, correlationId });
      reply.header('x-correlation-id', correlationId);
      context.with(ctx, () => armazem.run({ correlationId }, () => done()));
    });

    app.addHook('onError', (request, _reply, erro, done) => {
      dados.get(request.raw)?.span?.recordException(erro);
      done();
    });

    app.addHook('onResponse', (request, reply, done) => {
      const d = dados.get(request.raw);
      if (!d) return done();
      const route = request.routeOptions?.url ?? (reply.statusCode === 404 ? 'nao_encontrada' : 'desconhecida');
      const method = request.method;
      const status_code = String(reply.statusCode);
      const segundos = Number(process.hrtime.bigint() - d.inicio) / 1e9;

      this.requisicoes.inc({ method, route, status_code });
      this.duracao.observe({ method, route, status_code }, segundos);
      this.tamanhoReq.observe({ method, route }, Number(request.headers['content-length'] ?? 0));
      this.tamanhoResp.observe({ method, route }, Number(reply.getHeader('content-length') ?? 0));

      if (d.span) {
        d.span.updateName(`${method} ${route}`);
        d.span.setAttributes({ 'http.route': route, 'http.response.status_code': reply.statusCode });
        if (reply.statusCode >= 500) d.span.setStatus({ code: SpanStatusCode.ERROR });
        d.span.end();
      }

      const nivel = reply.statusCode >= 500 ? 'error' : reply.statusCode >= 400 ? 'warn' : route === '/health' ? 'debug' : 'info';
      const ctx = d.span ? trace.setSpan(ROOT_CONTEXT, d.span) : ROOT_CONTEXT;
      context.with(ctx, () => armazem.run({ correlationId: d.correlationId }, () => {
        this.logger[nivel]({ method, route, url: request.url, status: reply.statusCode, duracaoMs: Math.round(segundos * 1000 * 100) / 100 }, 'requisição concluída');
      }));
      done();
    });
  }

  // ---- RabbitMQ ---------------------------------------------------------
  /** Cabeçalhos para propagar traceparent + x-correlation-id em mensagens e chamadas HTTP. */
  cabecalhos(): Record<string, string> {
    const h: Record<string, string> = {};
    propagation.inject(context.active(), h);
    const id = correlacaoAtual();
    if (id) h['x-correlation-id'] = id;
    return h;
  }

  /** Cria um span PRODUCER e entrega os cabeçalhos que devem ir na mensagem. */
  async comSpanProdutor<T>(fila: string, fn: (cabecalhos: Record<string, string>) => Promise<T>): Promise<T> {
    const span = this.tracer.startSpan(`publish ${fila}`, {
      kind: SpanKind.PRODUCER,
      attributes: { 'messaging.system': 'rabbitmq', 'messaging.destination.name': fila },
    });
    try {
      const resultado = await context.with(trace.setSpan(context.active(), span), () => fn(this.cabecalhos()));
      this.publicadas.inc({ fila });
      return resultado;
    } catch (erro) {
      span.recordException(erro as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw erro;
    } finally {
      span.end();
    }
  }

  /** Envolve um handler de fila: continua o trace da mensagem, registra métricas e logs. */
  instrumentarConsumo<M>(fila: string, handler: (corpo: M, msg: ConsumeMessage) => Promise<void>): (corpo: M, msg: ConsumeMessage) => Promise<void> {
    return async (corpo, msg) => {
      const carrier: Record<string, string> = {};
      for (const [chave, valor] of Object.entries(msg.properties.headers ?? {})) {
        if (typeof valor === 'string') carrier[chave] = valor;
        else if (Buffer.isBuffer(valor)) carrier[chave] = valor.toString('utf-8');
      }
      const pai = propagation.extract(ROOT_CONTEXT, carrier);
      const span = this.tracer.startSpan(`consume ${fila}`, {
        kind: SpanKind.CONSUMER,
        attributes: { 'messaging.system': 'rabbitmq', 'messaging.destination.name': fila },
      }, pai);
      const correlationId = carrier['x-correlation-id'] ?? idValido(span) ?? randomUUID();
      const inicio = process.hrtime.bigint();
      let resultado = 'ok';
      try {
        await context.with(trace.setSpan(pai, span), () => armazem.run({ correlationId }, async () => {
          this.logger.debug({ fila }, 'mensagem recebida');
          await handler(corpo, msg);
        }));
      } catch (erro) {
        resultado = 'erro';
        span.recordException(erro as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw erro;
      } finally {
        this.mensagens.inc({ fila, resultado });
        this.mensagemDuracao.observe({ fila }, Number(process.hrtime.bigint() - inicio) / 1e9);
        span.end();
      }
    };
  }
}

/** Gauges com o estado de configuração comum (permitem correlacionar mudanças com desempenho no Grafana). */
export function registrarMetricasConfiguracao(obs: Observabilidade, comum: ConfiguracaoComum): void {
  obs.medidor('cinebridge_config_amostragem_tracing', 'Taxa de amostragem de traces (0 a 1)', [], (g) => { g.set(comum.amostragemTracing); });
  obs.medidor('cinebridge_config_nivel_log', 'Nível de log atual (pino: 20=debug, 30=info, 40=warn, 50=error)', [], (g) => { g.set(obs.logger.levelVal); });
  obs.medidor('cinebridge_config_versao', 'Versão do último comando de governança aplicado', [], (g) => { g.set(comum.versao); });
}

/** Coleta de gauge que nunca derruba o /metrics: em caso de erro mantém o último valor e registra um aviso. */
export function coletaSegura(logger: Logger, nome: string, coletar: (g: Gauge<string>) => Promise<void>): (g: Gauge<string>) => Promise<void> {
  return async (g) => {
    try { await coletar(g); } catch (erro) {
      logger.warn({ metrica: nome, erro: erro instanceof Error ? erro.message : String(erro) }, 'falha ao coletar métrica de negócio');
    }
  };
}
