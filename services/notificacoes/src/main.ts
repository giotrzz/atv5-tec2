import Fastify from 'fastify';
import { conectarBanco, bancoSaudavel } from './db.js';
import { conectarRabbit, consumir } from './rabbit.js';
import { registrarHealth } from './health.js';
import { DespachanteEventos, NotificadorEmail, NotificadorInterno, EventoProjeto } from './observadores.js';
import { iniciarTracing } from './observabilidade/tracing.js';
import { Observabilidade, ConfiguracaoComum, consumirConfiguracao, registrarMetricasConfiguracao } from './observabilidade/nucleo.js';

const SERVICO = 'cinebridge-notificacoes';
const FILA_EVENTOS = 'eventos-projetos';

async function iniciar() {
  const porta = Number(process.env.PORT ?? 3003);
  const amostrador = iniciarTracing(SERVICO);
  const obs = new Observabilidade(SERVICO);
  const log = obs.logger;

  const pool = await conectarBanco(process.env.DATABASE_URL!);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notificacoes (
      id SERIAL PRIMARY KEY, tipo TEXT NOT NULL, canal TEXT NOT NULL, destinatario TEXT NOT NULL,
      mensagem TEXT NOT NULL, projeto_id TEXT, criada_em TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  const rabbit = await conectarRabbit(process.env.RABBITMQ_URL!);

  // Taxa de entrega por canal = entregues / (entregues + falhas); "entregue" = persistida e despachada.
  const notificacoes = obs.contador('cinebridge_notificacoes_total', 'Notificações processadas por canal', ['canal', 'resultado']);
  const aoEntregar = (canal: string, entregue: boolean) => notificacoes.inc({ canal, resultado: entregue ? 'entregue' : 'falha' });

  const config = new ConfiguracaoComum(log, amostrador);
  registrarMetricasConfiguracao(obs, config);
  await consumirConfiguracao(rabbit.canal, SERVICO, log, (cmd) => { config.aplicar(cmd); });

  const despachante = new DespachanteEventos();
  despachante.adicionar(new NotificadorEmail(pool, aoEntregar));
  despachante.adicionar(new NotificadorInterno(pool, aoEntregar));

  await consumir(rabbit.canal, FILA_EVENTOS, obs.instrumentarConsumo<EventoProjeto>(FILA_EVENTOS, async (evento) => {
    await despachante.despachar(evento);
  }));
  log.info({ fila: FILA_EVENTOS }, 'consumindo fila');

  const app = Fastify({ logger: log, disableRequestLogging: true });
  obs.instrumentarFastify(app);
  registrarHealth(app, { postgres: () => bancoSaudavel(pool), rabbitmq: () => rabbit.saudavel() });
  app.get('/notificacoes', async () => (await pool.query('SELECT * FROM notificacoes ORDER BY id DESC LIMIT 100')).rows);

  await app.listen({ port: porta, host: '0.0.0.0' });
  log.info({ porta }, 'cinebridge-notificacoes rodando');
}

iniciar().catch((erro) => {
  console.error(JSON.stringify({ level: 'fatal', servico: SERVICO, timestamp: new Date().toISOString(), mensagem: 'falha ao iniciar', erro: erro instanceof Error ? erro.stack : String(erro) }));
  process.exit(1);
});
