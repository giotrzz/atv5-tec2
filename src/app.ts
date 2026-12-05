import Fastify from 'fastify';
import { OrquestradorPadrao } from './orchestration/OrquestradorPadrao.js';
import { RegrasOrcamento } from './strategies/RegrasOrcamento.js';
import { SistemaRecomendacao } from './observers/SistemaRecomendacao.js';
import { NotificadorEmail } from './observers/NotificadorEmail.js';
import { NotificadorInterno } from './observers/NotificadorInterno.js';
import { AuditoriaRecomendacao } from './observers/AuditoriaRecomendacao.js';
import { PilhaDecoradores } from './decorators/PilhaDecoradores.js';
import { RecomendadorBase } from './decorators/RecomendadorBase.js';
import { registrarRotas, Mensageria } from './http/rotas.js';
import { Observabilidade, criarLogger, AmostradorAjustavel } from './observabilidade/nucleo.js';
import { ObservabilidadeApi } from './observabilidade/ObservabilidadeApi.js';

export interface OpcoesApp {
  /** Ponte com o RabbitMQ (ATV4). Sem ela, a API funciona como nas atividades anteriores. */
  mensageria?: Mensageria;
  /** Política de decoradores, ex.: "cache,auditoria,compressao". Vazio = sem decoradores. */
  decoradores?: string;
  /** Observabilidade (ATV5). Se omitida, cria uma própria (logs silenciosos sob o vitest). */
  observabilidade?: Observabilidade;
  /** Amostrador de traces cuja taxa a governança pode ajustar (criado em tracing.ts). */
  amostrador?: AmostradorAjustavel;
}

export interface SistemaInstrumentado {
  sistema: SistemaRecomendacao;
  pilha?: PilhaDecoradores;
}

export function criarSistemaInstrumentado(opcoes: OpcoesApp = {}): SistemaInstrumentado {
  const orquestrador = new OrquestradorPadrao();
  const estrategiaInicial = new RegrasOrcamento();
  const sistema = new SistemaRecomendacao(orquestrador, estrategiaInicial);

  sistema.adicionarObservador(new NotificadorEmail());
  sistema.adicionarObservador(new NotificadorInterno());
  sistema.adicionarObservador(new AuditoriaRecomendacao());

  let pilha: PilhaDecoradores | undefined;
  if (opcoes.decoradores?.trim()) {
    pilha = PilhaDecoradores.deTexto(opcoes.decoradores);
    const pilhaAtiva = pilha;
    sistema.definirDecoradores((estrategia) => pilhaAtiva.aplicar(new RecomendadorBase(estrategia)));
  }
  return { sistema, pilha };
}

export function criarSistema(opcoes: OpcoesApp = {}): SistemaRecomendacao {
  return criarSistemaInstrumentado(opcoes).sistema;
}

export function criarApp(opcoes: OpcoesApp = {}) {
  return montarApp(opcoes).app;
}

/** Igual a criarApp, mas devolve também a ponte de observabilidade (usada por main.ts e pelos testes). */
export function montarApp(opcoes: OpcoesApp = {}) {
  const obs = opcoes.observabilidade
    ?? new Observabilidade('cinebridge-api', { logger: criarLogger('cinebridge-api', process.env.VITEST ? 'silent' : undefined) });
  const app = Fastify({ logger: obs.logger, disableRequestLogging: true });
  const { sistema, pilha } = criarSistemaInstrumentado(opcoes);
  const observabilidadeApi = new ObservabilidadeApi(obs, sistema, pilha, opcoes.amostrador);
  obs.instrumentarFastify(app);
  registrarRotas(app, sistema, opcoes.mensageria);
  return { app, sistema, observabilidadeApi };
}
