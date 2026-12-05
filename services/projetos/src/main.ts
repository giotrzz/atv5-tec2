import Fastify from 'fastify';
import { conectarBanco, bancoSaudavel } from './db.js';
import { conectarRabbit, consumir, publicar } from './rabbit.js';
import { registrarHealth } from './health.js';
import { iniciarTracing } from './observabilidade/tracing.js';
import { Observabilidade, ConfiguracaoComum, consumirConfiguracao, registrarMetricasConfiguracao, coletaSegura } from './observabilidade/nucleo.js';

const SERVICO = 'cinebridge-projetos';
const FILA_REGISTRO = 'registro-projetos';
const FILA_EVENTOS = 'eventos-projetos';

interface MembroRecomendado { papel: string; profissionalId: string }

async function iniciar() {
  const porta = Number(process.env.PORT ?? 3002);
  const amostrador = iniciarTracing(SERVICO);
  const obs = new Observabilidade(SERVICO);
  const log = obs.logger;

  const pool = await conectarBanco(process.env.DATABASE_URL!);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS projetos (
      id TEXT PRIMARY KEY, genero TEXT NOT NULL, duracao INT NOT NULL, orcamento NUMERIC(14,2) NOT NULL,
      prazo TIMESTAMPTZ NOT NULL, papeis JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'ATIVO',
      criado_em TIMESTAMPTZ NOT NULL DEFAULT now(), atualizado_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS recomendacoes (
      id SERIAL PRIMARY KEY, projeto_id TEXT NOT NULL REFERENCES projetos(id),
      equipe JSONB NOT NULL, criada_em TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS convites (
      projeto_id TEXT NOT NULL REFERENCES projetos(id), profissional_id TEXT NOT NULL, papel TEXT NOT NULL,
      resultado TEXT NOT NULL CHECK (resultado IN ('aceito','recusado')),
      respondido_em TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (projeto_id, profissional_id)
    );`);
  const rabbit = await conectarRabbit(process.env.RABBITMQ_URL!);
  await rabbit.canal.assertQueue(FILA_EVENTOS, { durable: true });

  // ---- métricas de domínio ------------------------------------------------------------------------
  obs.medidor('cinebridge_projetos_ativos', 'Projetos ativos por gênero', ['genero'], coletaSegura(log, 'projetos_ativos', async (g) => {
    const { rows } = await pool.query("SELECT LOWER(TRIM(genero)) AS genero, COUNT(*)::int AS total FROM projetos WHERE status = 'ATIVO' GROUP BY 1");
    g.reset();
    for (const r of rows) g.set({ genero: r.genero }, r.total);
  }));
  // Receita potencial = soma dos orçamentos dos projetos ativos (valor que a plataforma ajuda a executar).
  obs.medidor('cinebridge_receita_potencial_reais', 'Soma dos orçamentos dos projetos ativos (R$)', [], coletaSegura(log, 'receita_potencial', async (g) => {
    const { rows } = await pool.query("SELECT COALESCE(SUM(orcamento), 0)::float8 AS total FROM projetos WHERE status = 'ATIVO'");
    g.set(rows[0].total);
  }));
  const convites = obs.contador('cinebridge_convites_total', 'Respostas de profissionais a convites de equipe', ['resultado']);
  const equipesFormadas = obs.contador('cinebridge_equipes_formadas_total', 'Equipes com todos os convites aceitos');
  const formacao = obs.histograma('cinebridge_formacao_equipe_segundos', 'Tempo entre a recomendação e a aceitação do último convite', [], [60, 300, 900, 3600, 4 * 3600, 24 * 3600, 3 * 24 * 3600]);

  // ---- configuração dinâmica (nível de log / amostragem de traces) --------------------------------
  const config = new ConfiguracaoComum(log, amostrador);
  registrarMetricasConfiguracao(obs, config);
  await consumirConfiguracao(rabbit.canal, SERVICO, log, (cmd) => { config.aplicar(cmd); });

  const publicarEvento = (evento: Record<string, unknown>) =>
    obs.comSpanProdutor(FILA_EVENTOS, (headers) => publicar(rabbit.canal, FILA_EVENTOS, evento, { headers }));

  // A API publica a recomendação gerada; aqui o projeto é registrado (fonte de verdade)
  // e um evento é publicado para o serviço de notificações.
  await consumir(rabbit.canal, FILA_REGISTRO, obs.instrumentarConsumo<any>(FILA_REGISTRO, async (msg) => {
    const p = msg.projeto;
    const existente = await pool.query('SELECT 1 FROM projetos WHERE id = $1', [p.id]);
    await pool.query(
      `INSERT INTO projetos (id, genero, duracao, orcamento, prazo, papeis)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET genero=$2, duracao=$3, orcamento=$4, prazo=$5, papeis=$6, atualizado_em=now()`,
      [p.id, p.genero, p.duracao, p.orcamento, p.prazo, JSON.stringify(p.papeisObrigatorios)],
    );
    await pool.query('INSERT INTO recomendacoes (projeto_id, equipe) VALUES ($1,$2)', [p.id, JSON.stringify(msg.equipe)]);
    // Nova recomendação reinicia a rodada de convites do projeto.
    await pool.query('DELETE FROM convites WHERE projeto_id = $1', [p.id]);

    await publicarEvento({
      tipo: existente.rowCount ? 'PROJETO_ATUALIZADO' : 'PROJETO_CRIADO',
      projetoId: p.id,
      genero: p.genero,
      equipe: msg.equipe,
      ocorridoEm: new Date().toISOString(),
    });
    log.info({ projetoId: p.id }, 'projeto registrado e evento publicado');
  }));
  log.info({ fila: FILA_REGISTRO }, 'consumindo fila');

  const app = Fastify({ logger: log, disableRequestLogging: true });
  obs.instrumentarFastify(app);
  registrarHealth(app, { postgres: () => bancoSaudavel(pool), rabbitmq: () => rabbit.saudavel() });

  app.get('/projetos', async () => (await pool.query('SELECT * FROM projetos ORDER BY criado_em DESC')).rows);

  app.get<{ Params: { id: string } }>('/projetos/:id', async (req, reply) => {
    const projeto = await pool.query('SELECT * FROM projetos WHERE id = $1', [req.params.id]);
    if (!projeto.rowCount) return reply.status(404).send({ erro: 'Projeto não encontrado.' });
    const recs = await pool.query('SELECT equipe, criada_em FROM recomendacoes WHERE projeto_id = $1 ORDER BY id DESC', [req.params.id]);
    return { ...projeto.rows[0], recomendacoes: recs.rows };
  });

  app.post<{ Params: { id: string } }>('/projetos/:id/finalizar', async (req, reply) => {
    const r = await pool.query("UPDATE projetos SET status='FINALIZADO', atualizado_em=now() WHERE id=$1 RETURNING id", [req.params.id]);
    if (!r.rowCount) return reply.status(404).send({ erro: 'Projeto não encontrado.' });
    await publicarEvento({ tipo: 'PROJETO_FINALIZADO', projetoId: req.params.id, ocorridoEm: new Date().toISOString() });
    return { id: req.params.id, status: 'FINALIZADO' };
  });

  // Resposta de um profissional ao convite da última recomendação. Alimenta a taxa de aceitação
  // e o tempo de formação de equipe (quando o último convite pendente é aceito).
  app.post<{ Params: { id: string; profissionalId: string }; Body: { aceito?: boolean } }>(
    '/projetos/:id/convites/:profissionalId',
    async (req, reply) => {
      const { id, profissionalId } = req.params;
      if (typeof req.body?.aceito !== 'boolean') return reply.status(400).send({ erro: 'Campo obrigatório: aceito (boolean).' });
      const aceito = req.body.aceito;

      const ultima = await pool.query('SELECT equipe, criada_em FROM recomendacoes WHERE projeto_id = $1 ORDER BY id DESC LIMIT 1', [id]);
      if (!ultima.rowCount) return reply.status(404).send({ erro: 'Projeto sem recomendação registrada.' });
      const membros: MembroRecomendado[] = ultima.rows[0].equipe?.membros ?? [];
      const membro = membros.find((m) => m.profissionalId === profissionalId);
      if (!membro) return reply.status(404).send({ erro: 'Profissional não faz parte da equipe recomendada.' });

      const inserido = await pool.query(
        `INSERT INTO convites (projeto_id, profissional_id, papel, resultado) VALUES ($1,$2,$3,$4)
         ON CONFLICT DO NOTHING RETURNING 1`,
        [id, profissionalId, membro.papel, aceito ? 'aceito' : 'recusado'],
      );
      if (!inserido.rowCount) return reply.status(409).send({ erro: 'Convite já respondido.' });
      convites.inc({ resultado: aceito ? 'aceito' : 'recusado' });

      let equipeFormada = false;
      if (aceito) {
        const aceitos = await pool.query("SELECT COUNT(DISTINCT profissional_id)::int AS total FROM convites WHERE projeto_id = $1 AND resultado = 'aceito'", [id]);
        const esperados = new Set(membros.map((m) => m.profissionalId)).size;
        if (esperados > 0 && aceitos.rows[0].total >= esperados) {
          equipeFormada = true;
          const segundos = (Date.now() - new Date(ultima.rows[0].criada_em).getTime()) / 1000;
          formacao.observe(segundos);
          equipesFormadas.inc();
          await publicarEvento({ tipo: 'EQUIPE_FORMADA', projetoId: id, tempoFormacaoSegundos: segundos, ocorridoEm: new Date().toISOString() });
          log.info({ projetoId: id, tempoFormacaoSegundos: segundos }, 'equipe formada');
        }
      }
      return reply.status(201).send({ projetoId: id, profissionalId, resultado: aceito ? 'aceito' : 'recusado', equipeFormada });
    },
  );

  await app.listen({ port: porta, host: '0.0.0.0' });
  log.info({ porta }, 'cinebridge-projetos rodando');
}

iniciar().catch((erro) => {
  console.error(JSON.stringify({ level: 'fatal', servico: SERVICO, timestamp: new Date().toISOString(), mensagem: 'falha ao iniciar', erro: erro instanceof Error ? erro.stack : String(erro) }));
  process.exit(1);
});
