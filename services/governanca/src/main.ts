import Fastify from 'fastify';
import { lerConfig } from './config.js';
import { GerenciadorEstado } from './estado.js';
import { Auditoria } from './auditoria.js';
import { Contexto, Telemetria } from './contexto.js';
import { ClientePrometheus } from './prometheus.js';
import { ClienteDockerHttp } from './docker.js';
import { conectarRabbit, publicarComando } from './rabbit.js';
import { Motor } from './motor.js';
import { tamanhoDiretorio } from './volume.js';
import { RegraEstrategia } from './regras/RegraEstrategia.js';
import { RegraCache } from './regras/RegraCache.js';
import { RegraEscalonamento } from './regras/RegraEscalonamento.js';
import { RegraVolume } from './regras/RegraVolume.js';
import { iniciarTracing } from './observabilidade/tracing.js';
import { Observabilidade, comCorrelacao } from './observabilidade/nucleo.js';
import { randomUUID } from 'node:crypto';

const SERVICO = 'cinebridge-governanca';
const DIR_DADOS = process.env.GOV_DIR_DADOS ?? '/dados/governanca';

async function iniciar() {
  const porta = Number(process.env.PORT ?? 3004);
  const config = lerConfig();
  iniciarTracing(SERVICO);
  const obs = new Observabilidade(SERVICO);
  const log = obs.logger;

  const rabbit = await conectarRabbit(process.env.RABBITMQ_URL!);
  const estado = GerenciadorEstado.carregar(`${DIR_DADOS}/estado.json`, {
    estrategia: 'padrao',
    cacheTtlSegundos: config.inicial.cacheTtlSegundos,
    cacheMaxEntradas: config.inicial.cacheMaxEntradas,
    amostragemTracing: 1,
    nivelLog: 'info',
  });
  const auditoria = new Auditoria(log, `${DIR_DADOS}/auditoria.jsonl`);

  // ---- métricas da própria governança -----------------------------------------------------------
  const acoes = obs.contador('cinebridge_governanca_acoes_total', 'Ações autônomas executadas pela governança', ['regra', 'acao']);
  const avaliacoes = obs.contador('cinebridge_governanca_avaliacoes_total', 'Avaliações de regras', ['regra', 'resultado']);
  const replicas = obs.medidor('cinebridge_governanca_replicas', 'Instâncias extras (além do container original) por serviço', ['servico']);
  const volume = obs.medidor('cinebridge_governanca_volume_bytes', 'Tamanho dos volumes de observabilidade', ['volume']);
  obs.medidor('cinebridge_governanca_estado_modo_rapido', '1 se a estratégia rápida está desejada', [], (g) => { g.set(estado.atual.estrategia === 'rapida' ? 1 : 0); });
  obs.medidor('cinebridge_governanca_estado_versao', 'Versão do estado desejado', [], (g) => { g.set(estado.atual.versao); });
  const telemetria: Telemetria = {
    aoAgir: (regra, acao) => acoes.inc({ regra, acao }),
    aoMedirReplicas: (servico, extras) => replicas.set({ servico }, extras),
    aoMedirVolume: (nome, bytes) => volume.set({ volume: nome }, bytes),
  };

  // ---- publicação do estado desejado ------------------------------------------------------------
  const publicarEstado = async (motivo: string) => {
    const e = estado.atual;
    const base = { versao: e.versao, emitidoEm: new Date().toISOString(), motivo };
    await comCorrelacao(randomUUID(), async () => {
      const headers = obs.cabecalhos();
      await publicarComando(rabbit.canal, 'config.todos', { ...base, configuracao: { amostragemTracing: e.amostragemTracing, nivelLog: e.nivelLog } }, headers);
      await publicarComando(rabbit.canal, 'config.cinebridge-api', {
        ...base,
        configuracao: { estrategia: e.estrategia, cacheTtlSegundos: e.cacheTtlSegundos, cacheMaxEntradas: e.cacheMaxEntradas },
      }, headers);
    });
  };

  const ctx = new Contexto({
    config,
    prom: new ClientePrometheus(process.env.PROMETHEUS_URL ?? 'http://cinebridge-prometheus:9090'),
    docker: new ClienteDockerHttp(process.env.DOCKER_SOCKET ?? '/var/run/docker.sock'),
    estado,
    auditoria,
    telemetria,
    publicarEstado,
  });
  const motor = new Motor(
    ctx,
    [new RegraEstrategia(config.latencia), new RegraCache(config.cache), new RegraEscalonamento(config.escala), new RegraVolume(config.volume, tamanhoDiretorio)],
    log,
    ({ regra, resultado }) => avaliacoes.inc({ regra, resultado }),
  );

  // Ciclos sem sobreposição: o próximo só agenda quando o anterior termina.
  const ciclo = async () => {
    await motor.executarCiclo();
    setTimeout(() => { void ciclo(); }, config.intervaloAvaliacaoMs).unref();
  };
  void ciclo();

  // Reenvio periódico do estado desejado: novas réplicas e serviços reiniciados convergem sozinhos.
  const batimento = setInterval(() => {
    publicarEstado('reenvio periódico').catch((erro) => log.warn({ erro: String(erro) }, 'falha ao reenviar o estado desejado'));
  }, config.republicarMs);
  batimento.unref();
  await publicarEstado('inicialização');

  const app = Fastify({ logger: log, disableRequestLogging: true });
  obs.instrumentarFastify(app);
  app.get('/health', async (_req, reply) => {
    const ok = rabbit.saudavel();
    return reply.status(ok ? 200 : 503).send({ status: ok ? 'ok' : 'indisponivel', rabbitmq: ok ? 'ok' : 'falha' });
  });
  app.get('/estado', async () => estado.atual);
  app.get('/auditoria', async () => auditoria.listar());

  await app.listen({ port: porta, host: '0.0.0.0' });
  log.info({ porta, config }, 'cinebridge-governanca rodando');
}

iniciar().catch((erro) => {
  console.error(JSON.stringify({ level: 'fatal', servico: SERVICO, timestamp: new Date().toISOString(), mensagem: 'falha ao iniciar', erro: erro instanceof Error ? erro.stack : String(erro) }));
  process.exit(1);
});
