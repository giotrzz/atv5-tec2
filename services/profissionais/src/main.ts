import Fastify from 'fastify';
import { conectarBanco, bancoSaudavel } from './db.js';
import { conectarRabbit, consumir } from './rabbit.js';
import { registrarHealth } from './health.js';
import { criarSchema, semear, listar, inserir, ProfissionalDTO } from './repositorio.js';
import { iniciarTracing } from './observabilidade/tracing.js';
import { Observabilidade, ConfiguracaoComum, consumirConfiguracao, registrarMetricasConfiguracao, coletaSegura } from './observabilidade/nucleo.js';

const SERVICO = 'cinebridge-profissionais';
const FILA_CONSULTA = 'consulta-profissionais';

async function iniciar() {
  const porta = Number(process.env.PORT ?? 3001);
  const amostrador = iniciarTracing(SERVICO);
  const obs = new Observabilidade(SERVICO);
  const log = obs.logger;

  const pool = await conectarBanco(process.env.DATABASE_URL!);
  await criarSchema(pool);
  await semear(pool);
  const rabbit = await conectarRabbit(process.env.RABBITMQ_URL!);

  // ---- métricas de domínio (consultadas no banco a cada scrape) ---------------------------------
  obs.medidor('cinebridge_profissionais_total', 'Profissionais cadastrados', [], coletaSegura(log, 'profissionais_total', async (g) => {
    const { rows } = await pool.query('SELECT COUNT(*)::int AS total FROM profissionais');
    g.set(rows[0].total);
  }));
  obs.medidor('cinebridge_profissionais_por_especialidade', 'Profissionais por especialidade (competência)', ['especialidade'], coletaSegura(log, 'profissionais_por_especialidade', async (g) => {
    const { rows } = await pool.query(
      `SELECT c->>'nome' AS especialidade, COUNT(DISTINCT p.id)::int AS total
         FROM profissionais p, jsonb_array_elements(p.competencias) c
        GROUP BY 1 ORDER BY 1`);
    g.reset();
    for (const r of rows) g.set({ especialidade: r.especialidade }, r.total);
  }));

  // ---- configuração dinâmica (nível de log / amostragem de traces) ------------------------------
  const config = new ConfiguracaoComum(log, amostrador);
  registrarMetricasConfiguracao(obs, config);
  await consumirConfiguracao(rabbit.canal, SERVICO, log, (cmd) => { config.aplicar(cmd); });

  // Consumidor RPC: responde na fila indicada em replyTo, com o mesmo correlationId.
  await consumir(rabbit.canal, FILA_CONSULTA, obs.instrumentarConsumo<any>(FILA_CONSULTA, async (corpo, msg) => {
    const { replyTo, correlationId } = msg.properties;
    let resposta: unknown;
    try {
      resposta = { profissionais: await listar(pool, corpo?.criterios ?? {}) };
    } catch (erro) {
      resposta = { erro: erro instanceof Error ? erro.message : 'erro ao consultar profissionais' };
    }
    if (replyTo) {
      rabbit.canal.sendToQueue(replyTo, Buffer.from(JSON.stringify(resposta)), { correlationId, contentType: 'application/json' });
    }
  }));
  log.info({ fila: FILA_CONSULTA }, 'consumindo fila');

  const app = Fastify({ logger: log, disableRequestLogging: true });
  obs.instrumentarFastify(app);
  registrarHealth(app, { postgres: () => bancoSaudavel(pool), rabbitmq: () => rabbit.saudavel() });

  app.get('/profissionais', async () => listar(pool));
  app.post<{ Body: ProfissionalDTO }>('/profissionais', async (req, reply) => {
    const p = req.body;
    if (!p?.id || !p?.nome || !p?.disponibilidade || typeof p.precoMedio !== 'number') {
      return reply.status(400).send({ erro: 'Campos obrigatórios: id, nome, disponibilidade, precoMedio.' });
    }
    await inserir(pool, { ...p, competencias: p.competencias ?? [], avaliacoes: p.avaliacoes ?? [] });
    return reply.status(201).send({ id: p.id });
  });

  await app.listen({ port: porta, host: '0.0.0.0' });
  log.info({ porta }, 'cinebridge-profissionais rodando');
}

iniciar().catch((erro) => {
  // O logger padrão já escreve em JSON; mantém a mensagem de erro completa para diagnóstico.
  console.error(JSON.stringify({ level: 'fatal', servico: SERVICO, timestamp: new Date().toISOString(), mensagem: 'falha ao iniciar', erro: erro instanceof Error ? erro.stack : String(erro) }));
  process.exit(1);
});
