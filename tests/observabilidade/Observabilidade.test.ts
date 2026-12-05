import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { montarApp } from '../../src/app.js';
import { Observabilidade, criarLogger, comCorrelacao, ComandoConfiguracao } from '../../src/observabilidade/nucleo.js';
import { CacheDecorator } from '../../src/decorators/CacheDecorator.js';
import { RegrasOrcamento } from '../../src/strategies/RegrasOrcamento.js';
import { Projeto } from '../../src/domain/entities/Projeto.js';
import { Profissional } from '../../src/domain/entities/Profissional.js';
import { Competencia } from '../../src/domain/entities/Competencia.js';
import { Papel } from '../../src/domain/enums/Papel.js';

const projeto = (id: string) => ({ id, genero: 'Ficção', duracao: 90, orcamento: 10000, prazo: '2026-12-01T00:00:00.000Z', papeisObrigatorios: ['DIRETOR'] });
const profissionais = [{
  id: 'p1', nome: 'Ana', competencias: [{ nome: 'Direção', nivel: 9 }], precoMedio: 1000,
  disponibilidade: { inicio: '2026-01-01T00:00:00.000Z', fim: '2026-12-31T00:00:00.000Z' },
  avaliacoes: [{ nota: 4, comentario: 'ok', data: '2026-02-01T00:00:00.000Z' }],
}];
const post = (app: ReturnType<typeof montarApp>['app'], id: string) =>
  app.inject({ method: 'POST', url: '/recomendacoes', payload: { projeto: projeto(id), profissionais } });
const metricas = async (app: ReturnType<typeof montarApp>['app']) => (await app.inject({ method: 'GET', url: '/metrics' })).body;
// A ordem dos labels no texto do Prometheus não é garantida: procura a linha pelos pares e pelo valor.
const tem = (corpo: string, nome: string, pares: string[], valor: string) =>
  corpo.split('\n').some((l) => l.startsWith(`${nome}{`) && pares.every((p) => l.includes(p)) && l.endsWith(` ${valor}`));
const comando = (versao: number, configuracao: ComandoConfiguracao['configuracao']): ComandoConfiguracao => ({ versao, emitidoEm: new Date().toISOString(), configuracao });

describe('observabilidade da API (ATV5)', () => {
  it('expõe /metrics no formato Prometheus com métricas HTTP, de domínio e do processo', async () => {
    const { app } = montarApp({ decoradores: 'cache' });
    expect((await post(app, 'p-a')).statusCode).toBe(200);
    const corpo = await metricas(app);
    expect(tem(corpo, 'http_requests_total', ['method="POST"', 'route="/recomendacoes"', 'status_code="200"', 'servico="cinebridge-api"'], '1')).toBe(true);
    expect(corpo).toContain('http_request_duration_seconds_bucket');
    expect(corpo).toContain('http_request_size_bytes_bucket');
    expect(tem(corpo, 'cinebridge_recomendacoes_total', ['genero="ficção"', 'algoritmo="RegrasOrcamento"'], '1')).toBe(true);
    expect(corpo).toContain('cinebridge_recomendacao_duracao_segundos_count{algoritmo="RegrasOrcamento"');
    expect(corpo).toContain('process_cpu_seconds_total');
    expect(corpo).toContain('nodejs_heap_size_used_bytes');
  });

  it('conta acertos e falhas do cache', async () => {
    const { app } = montarApp({ decoradores: 'cache' });
    await post(app, 'p-c'); await post(app, 'p-c');
    const corpo = await metricas(app);
    expect(corpo).toMatch(/cinebridge_cache_acessos_total\{resultado="miss"[^}]*\} 1/);
    expect(corpo).toMatch(/cinebridge_cache_acessos_total\{resultado="hit"[^}]*\} 1/);
  });

  it('modo rápido (comando da governança) troca o algoritmo e a mudança aparece nas métricas', async () => {
    const { app, observabilidadeApi, sistema } = montarApp({ decoradores: 'cache' });
    expect(observabilidadeApi.aplicarComando(comando(10, { estrategia: 'rapida' }))).toBe(true);
    expect(sistema.modoRapido).toBe(true);
    await post(app, 'p-r');
    const corpo = await metricas(app);
    expect(tem(corpo, 'cinebridge_config_modo_rapido', ['servico="cinebridge-api"'], '1')).toBe(true);
    expect(tem(corpo, 'cinebridge_config_versao', ['servico="cinebridge-api"'], '10')).toBe(true);
    // comando antigo é ignorado; o mesmo estado reenviado (heartbeat) é idempotente
    expect(observabilidadeApi.aplicarComando(comando(9, { estrategia: 'padrao' }))).toBe(false);
    expect(sistema.modoRapido).toBe(true);
    expect(observabilidadeApi.aplicarComando(comando(10, { estrategia: 'rapida' }))).toBe(true);
    observabilidadeApi.aplicarComando(comando(11, { estrategia: 'padrao' }));
    expect(sistema.modoRapido).toBe(false);
  });

  it('ajusta TTL e tamanho do cache em tempo de execução', async () => {
    const { app, observabilidadeApi } = montarApp({ decoradores: 'cache' });
    observabilidadeApi.aplicarComando(comando(1, { cacheTtlSegundos: 300, cacheMaxEntradas: 5 }));
    const corpo = await metricas(app);
    expect(tem(corpo, 'cinebridge_config_cache_ttl_segundos', ['servico='], '300')).toBe(true);
    expect(tem(corpo, 'cinebridge_config_cache_max_entradas', ['servico='], '5')).toBe(true);
  });

  it('altera o nível de log e a amostragem de traces por comando', () => {
    let taxa = 1;
    const { observabilidadeApi } = montarApp({ amostrador: { get taxa() { return taxa; }, definirTaxa: (t: number) => { taxa = t; } } });
    observabilidadeApi.aplicarComando(comando(1, { amostragemTracing: 0.25, nivelLog: 'warn' }));
    expect(taxa).toBe(0.25);
    expect(observabilidadeApi.obs.logger.level).toBe('warn');
  });
});

describe('CacheDecorator — tamanho máximo', () => {
  it('descarta as entradas mais antigas quando excede o limite', () => {
    const cache = new Map<string, any>();
    const disp = { inicio: new Date('2026-01-01'), fim: new Date('2026-12-31') };
    const profs = [new Profissional('p', 'P', [new Competencia('Direção', 5)], disp, 100)];
    const d = new CacheDecorator(new RegrasOrcamento(), { armazenamento: cache, maximoEntradas: 2 });
    for (const id of ['a', 'b', 'c']) d.recomendar(new Projeto(id, 'Ficção', 90, 1000, new Date('2026-12-01'), [Papel.DIRETOR]), profs);
    expect(cache.size).toBe(2);
  });
});

describe('logs estruturados e correlação', () => {
  it('escreve JSON com timestamp, level, servico, correlationId e mensagem', () => {
    const linhas: string[] = [];
    const destino = new Writable({ write(chunk, _enc, cb) { linhas.push(String(chunk)); cb(); } });
    const obs = new Observabilidade('cinebridge-teste', { logger: criarLogger('cinebridge-teste', 'info', destino) });
    comCorrelacao('corr-123', () => obs.logger.info({ extra: 1 }, 'olá'));
    const registro = JSON.parse(linhas[0]!);
    expect(registro).toMatchObject({ level: 'info', servico: 'cinebridge-teste', correlationId: 'corr-123', mensagem: 'olá', extra: 1 });
    expect(new Date(registro.timestamp).toString()).not.toBe('Invalid Date');
  });

  it('propaga x-correlation-id nos cabeçalhos de mensagens e responde com o mesmo id', async () => {
    const obs = new Observabilidade('cinebridge-teste', { logger: criarLogger('cinebridge-teste', 'silent') });
    expect(comCorrelacao('abc', () => obs.cabecalhos())['x-correlation-id']).toBe('abc');

    const { app } = montarApp();
    const r = await app.inject({ method: 'GET', url: '/health', headers: { 'x-correlation-id': 'req-42' } });
    expect(r.headers['x-correlation-id']).toBe('req-42');
  });
});
