import { montarApp } from './app.js';
import { conectarRabbit } from './mensageria/rabbit.js';
import { MensageriaRabbit } from './mensageria/MensageriaRabbit.js';
import { iniciarTracing } from './observabilidade/tracing.js';
import { Observabilidade, consumirConfiguracao } from './observabilidade/nucleo.js';

const SERVICO = 'cinebridge-api';

async function iniciar() {
  const porta = Number(process.env.PORT ?? 3000);
  const rabbitUrl = process.env.RABBITMQ_URL;

  const amostrador = iniciarTracing(SERVICO);
  const obs = new Observabilidade(SERVICO);

  const conexao = rabbitUrl ? await conectarRabbit(rabbitUrl) : undefined;
  const mensageria = conexao ? new MensageriaRabbit(conexao, obs) : undefined;
  const { app, observabilidadeApi } = montarApp({ mensageria, decoradores: process.env.DECORADORES, observabilidade: obs, amostrador });

  // Estado desejado publicado pelo cinebridge-governanca (estratégia, cache, amostragem, nível de log).
  if (conexao) {
    await consumirConfiguracao(conexao.canal, SERVICO, obs.logger, (cmd) => { observabilidadeApi.aplicarComando(cmd); });
  }

  try {
    await app.listen({ port: porta, host: '0.0.0.0' });
    obs.logger.info({ porta }, 'cinebridge-api rodando');
  } catch (erro) {
    obs.logger.error({ erro: erro instanceof Error ? erro.message : String(erro) }, 'falha ao iniciar a API');
    process.exit(1);
  }
}

void iniciar();
