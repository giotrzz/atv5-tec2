import test from 'node:test';
import assert from 'node:assert/strict';
import { lerConfig, Config } from '../src/config.js';
import { GerenciadorEstado } from '../src/estado.js';
import { Contexto, ConsultaPrometheus, ClienteDocker, ReplicaInfo, Regra } from '../src/contexto.js';
import { Auditor, RegistroAuditoria } from '../src/auditoria.js';
import { CondicaoSustentada } from '../src/regras/CondicaoSustentada.js';
import { RegraEstrategia } from '../src/regras/RegraEstrategia.js';
import { RegraCache } from '../src/regras/RegraCache.js';
import { RegraEscalonamento } from '../src/regras/RegraEscalonamento.js';
import { RegraVolume } from '../src/regras/RegraVolume.js';
import { Motor } from '../src/motor.js';

const MIN = 60_000;
const MB = 1024 * 1024;

class PromFalsa implements ConsultaPrometheus {
  constructor(public resposta: (promql: string) => number | undefined) {}
  async valor(promql: string) { return this.resposta(promql); }
}

class DockerFalso implements ClienteDocker {
  replicas: Record<string, ReplicaInfo[]> = {};
  criadas: string[] = [];
  removidas: string[] = [];
  private seq = 0;
  async listarReplicas(s: string) { return [...(this.replicas[s] ?? [])]; }
  async criarReplica(s: string) {
    const r = { id: `id-${++this.seq}`, nome: `${s}-r${this.seq}`, criadoEm: this.seq };
    (this.replicas[s] ??= []).push(r);
    this.criadas.push(s);
    return r;
  }
  async removerReplica(id: string) {
    for (const lista of Object.values(this.replicas)) {
      const i = lista.findIndex((r) => r.id === id);
      if (i >= 0) lista.splice(i, 1);
    }
    this.removidas.push(id);
  }
}

class AuditorFalso implements Auditor {
  registros: RegistroAuditoria[] = [];
  registrar(r: Omit<RegistroAuditoria, 'timestamp'>) {
    const c = { timestamp: 'x', ...r };
    this.registros.push(c);
    return c;
  }
}

function montar(prom: PromFalsa, config: Config = lerConfig({})) {
  const relogio = { t: 1_000_000 };
  const docker = new DockerFalso();
  const auditoria = new AuditorFalso();
  const publicacoes: string[] = [];
  const estado = new GerenciadorEstado(
    { estrategia: 'padrao', cacheTtlSegundos: 60, cacheMaxEntradas: 1000, amostragemTracing: 1, nivelLog: 'info', versao: 0 },
    () => relogio.t,
  );
  const ctx = new Contexto({ config, prom, docker, estado, auditoria, agora: () => relogio.t, publicarEstado: async (m) => { publicacoes.push(m); } });
  const avancar = (ms: number) => { relogio.t += ms; };
  return { ctx, docker, auditoria, publicacoes, estado, avancar, relogio, config };
}

// ---------------------------------------------------------------------------------------------
test('CondicaoSustentada só dispara após a duração contínua e zera quando a violação cessa', () => {
  const c = new CondicaoSustentada(5 * MIN);
  assert.equal(c.atualizar(true, 0), false);
  assert.equal(c.atualizar(true, 4 * MIN), false);
  assert.equal(c.atualizar(false, 4.5 * MIN), false); // interrompe
  assert.equal(c.atualizar(true, 5 * MIN), false);    // recomeça do zero
  assert.equal(c.atualizar(true, 10 * MIN), true);
  assert.equal(c.atualizar(undefined, 11 * MIN), false); // sem dados também zera
});

test('GerenciadorEstado: versão é monotônica e só muda quando o estado muda', () => {
  let t = 100;
  const e = new GerenciadorEstado({ estrategia: 'padrao', cacheTtlSegundos: 60, cacheMaxEntradas: 10, amostragemTracing: 1, nivelLog: 'info', versao: 0 }, () => t);
  assert.equal(e.alterar({ estrategia: 'rapida' }).versao, 100);
  assert.equal(e.alterar({ cacheTtlSegundos: 120 }).versao, 101); // relógio parado: ainda assim aumenta
  t = 500;
  assert.equal(e.alterar({ nivelLog: 'warn' }).versao, 500);
});

// ---------------------------------------------------------------------------------------------
test('RegraEstrategia: latência > 2s por 5 min alterna para a estratégia rápida e audita', async () => {
  const prom = new PromFalsa(() => 3.2);
  const { ctx, estado, auditoria, publicacoes, avancar, config } = montar(prom);
  const regra = new RegraEstrategia(config.latencia);

  for (let i = 0; i < 19; i++) { await regra.avaliar(ctx); avancar(15_000); } // 4min45
  assert.equal(estado.atual.estrategia, 'padrao');
  await regra.avaliar(ctx); // t = 285s → ainda não
  avancar(15_000);
  await regra.avaliar(ctx); // t = 300s → dispara
  assert.equal(estado.atual.estrategia, 'rapida');
  assert.equal(publicacoes.length, 1);
  assert.equal(auditoria.registros.length, 1);
  assert.equal(auditoria.registros[0]!.acao, 'alternar-para-estrategia-rapida');
});

test('RegraEstrategia: latência normal, picos curtos e ausência de dados nunca disparam', async () => {
  let valor: number | undefined = 1.0;
  const { ctx, estado, avancar, config } = montar(new PromFalsa(() => valor));
  const regra = new RegraEstrategia(config.latencia);
  for (let i = 0; i < 100; i++) { await regra.avaliar(ctx); avancar(15_000); }
  valor = 5; for (let i = 0; i < 10; i++) { await regra.avaliar(ctx); avancar(15_000); } // 2min30
  valor = 1; await regra.avaliar(ctx); avancar(15_000);
  valor = 5; for (let i = 0; i < 10; i++) { await regra.avaliar(ctx); avancar(15_000); } // recomeça
  valor = undefined; for (let i = 0; i < 40; i++) { await regra.avaliar(ctx); avancar(15_000); }
  assert.equal(estado.atual.estrategia, 'padrao');
});

test('RegraEstrategia: volta ao recomendador principal após o período de sondagem', async () => {
  const { ctx, estado, avancar, config } = montar(new PromFalsa(() => 9));
  const regra = new RegraEstrategia(config.latencia);
  for (let i = 0; i < 21; i++) { await regra.avaliar(ctx); avancar(15_000); }
  assert.equal(estado.atual.estrategia, 'rapida');
  avancar(config.latencia.reverterAposMs);
  await regra.avaliar(ctx);
  assert.equal(estado.atual.estrategia, 'padrao');
});

// ---------------------------------------------------------------------------------------------
function promCache(total: number, hits: number | undefined) {
  return new PromFalsa((q) => (q.includes('resultado="hit"') ? hits : total));
}

test('RegraCache: acerto < 30% dobra TTL e tamanho; respeita o intervalo entre ajustes', async () => {
  const { ctx, estado, avancar, config } = montar(promCache(100, 10));
  const regra = new RegraCache(config.cache);
  await regra.avaliar(ctx);
  assert.deepEqual([estado.atual.cacheTtlSegundos, estado.atual.cacheMaxEntradas], [120, 2000]);
  await regra.avaliar(ctx); // dentro do cooldown
  assert.equal(estado.atual.cacheTtlSegundos, 120);
  avancar(config.cache.cooldownMs);
  await regra.avaliar(ctx);
  assert.equal(estado.atual.cacheTtlSegundos, 240);
});

test('RegraCache: acerto > 80% reduz o TTL pela metade, sem passar do mínimo', async () => {
  const { ctx, estado, avancar, config } = montar(promCache(100, 95));
  const regra = new RegraCache(config.cache);
  for (let i = 0; i < 6; i++) { await regra.avaliar(ctx); avancar(config.cache.cooldownMs); }
  assert.equal(estado.atual.cacheTtlSegundos, config.cache.ttlMinS); // 60→30→15→10(piso)
});

test('RegraCache: faixa intermediária, poucas consultas e TTL no teto não geram ação', async () => {
  const meio = montar(promCache(100, 50));
  await new RegraCache(meio.config.cache).avaliar(meio.ctx);
  assert.equal(meio.estado.atual.versao, 0);

  const poucas = montar(promCache(5, 0));
  await new RegraCache(poucas.config.cache).avaliar(poucas.ctx);
  assert.equal(poucas.estado.atual.versao, 0);

  const teto = montar(promCache(100, 0));
  teto.estado.alterar({ cacheTtlSegundos: teto.config.cache.ttlMaxS, cacheMaxEntradas: teto.config.cache.maxEntradasMax });
  const v = teto.estado.atual.versao;
  await new RegraCache(teto.config.cache).avaliar(teto.ctx);
  assert.equal(teto.estado.atual.versao, v);
});

test('RegraCache: sem nenhum acerto registrado (série ausente) conta como taxa 0%', async () => {
  const { ctx, estado, config } = montar(promCache(100, undefined));
  await new RegraCache(config.cache).avaliar(ctx);
  assert.equal(estado.atual.cacheTtlSegundos, 120);
});

// ---------------------------------------------------------------------------------------------
test('RegraEscalonamento: CPU > 70% por 10 min inicia réplica; respeita o máximo de instâncias', async () => {
  const { ctx, docker, auditoria, avancar, config } = montar(new PromFalsa(() => 85));
  const cfg = { ...config.escala, servicos: ['cinebridge-api'] };
  const regra = new RegraEscalonamento(cfg);
  for (let i = 0; i < 40; i++) { await regra.avaliar(ctx); avancar(15_000); } // 10 min
  assert.equal(docker.criadas.length, 0); // 585s de violação: ainda não
  await regra.avaliar(ctx);
  assert.equal(docker.criadas.length, 1);
  assert.equal(auditoria.registros.at(-1)!.acao, 'iniciar-replica');

  // continua alto por mais 10 min → 2ª réplica (total 3 = máximo); depois, apenas "limite-de-replicas"
  for (let i = 0; i < 41; i++) { await regra.avaliar(ctx); avancar(15_000); }
  assert.equal(docker.criadas.length, 2);
  for (let i = 0; i < 41; i++) { await regra.avaliar(ctx); avancar(15_000); }
  assert.equal(docker.criadas.length, 2);
  assert.ok(auditoria.registros.some((r) => r.acao === 'limite-de-replicas'));
});

test('RegraEscalonamento: CPU < 30% por 10 min encerra a réplica mais nova e nunca o container original', async () => {
  const { ctx, docker, avancar, config } = montar(new PromFalsa(() => 5));
  docker.replicas['cinebridge-api'] = [
    { id: 'velha', nome: 'cinebridge-api-r1', criadoEm: 1 },
    { id: 'nova', nome: 'cinebridge-api-r2', criadoEm: 2 },
  ];
  const regra = new RegraEscalonamento({ ...config.escala, servicos: ['cinebridge-api'] });
  for (let i = 0; i < 41; i++) { await regra.avaliar(ctx); avancar(15_000); }
  assert.deepEqual(docker.removidas, ['nova']);
  for (let i = 0; i < 41; i++) { await regra.avaliar(ctx); avancar(15_000); }
  assert.deepEqual(docker.removidas, ['nova', 'velha']);
  for (let i = 0; i < 100; i++) { await regra.avaliar(ctx); avancar(15_000); }
  assert.equal(docker.removidas.length, 2); // sem réplicas extras: nada mais a encerrar
});

test('RegraEscalonamento: CPU na faixa intermediária ou sem dados não faz nada', async () => {
  let cpu: number | undefined = 50;
  const { ctx, docker, avancar, config } = montar(new PromFalsa(() => cpu));
  const regra = new RegraEscalonamento({ ...config.escala, servicos: ['cinebridge-api'] });
  for (let i = 0; i < 100; i++) { await regra.avaliar(ctx); avancar(15_000); }
  cpu = undefined;
  for (let i = 0; i < 100; i++) { await regra.avaliar(ctx); avancar(15_000); }
  assert.equal(docker.criadas.length + docker.removidas.length, 0);
});

// ---------------------------------------------------------------------------------------------
test('RegraVolume: acima do limite reduz amostragem em passos até o piso e eleva o nível de log', async () => {
  let bytes = 2000 * MB;
  const { ctx, estado, avancar, config } = montar(new PromFalsa(() => undefined));
  const regra = new RegraVolume({ ...config.volume, diretorios: { loki: '/l' } }, async () => bytes);
  await regra.avaliar(ctx);
  assert.deepEqual([estado.atual.amostragemTracing, estado.atual.nivelLog], [0.5, 'warn']);
  for (let i = 0; i < 6; i++) { avancar(config.volume.cooldownMs + config.volume.intervaloMs); await regra.avaliar(ctx); }
  assert.equal(estado.atual.amostragemTracing, config.volume.amostragemMin);
});

test('RegraVolume: crescimento acelerado dispara mesmo abaixo do limite; normalização restaura', async () => {
  let bytes = 100 * MB;
  const { ctx, estado, avancar, config } = montar(new PromFalsa(() => undefined));
  const regra = new RegraVolume({ ...config.volume, diretorios: { jaeger: '/j' } }, async () => bytes);
  await regra.avaliar(ctx);
  assert.equal(estado.atual.amostragemTracing, 1);
  avancar(10 * MIN); bytes = 400 * MB; // +300MB em 10 min = 1800MB/h > 200MB/h
  await regra.avaliar(ctx);
  assert.equal(estado.atual.amostragemTracing, 0.5);

  avancar(2 * 3_600_000); bytes = 50 * MB; // sem pressão e < 50% do limite
  await regra.avaliar(ctx);
  assert.deepEqual([estado.atual.amostragemTracing, estado.atual.nivelLog], [1, 'info']);
});

// ---------------------------------------------------------------------------------------------
test('Motor: erro em uma regra não impede as demais', async () => {
  const { ctx } = montar(new PromFalsa(() => undefined));
  const executadas: string[] = [];
  const quebrada: Regra = { nome: 'quebrada', avaliar: async () => { throw new Error('boom'); } };
  const boa: Regra = { nome: 'boa', avaliar: async () => { executadas.push('boa'); } };
  const resultados: string[] = [];
  const logger = { error: () => {} } as never;
  await new Motor(ctx, [quebrada, boa], logger, (r) => resultados.push(`${r.regra}:${r.resultado}`)).executarCiclo();
  assert.deepEqual(executadas, ['boa']);
  assert.deepEqual(resultados, ['quebrada:erro', 'boa:ok']);
});

test('lerConfig: padrões do enunciado e sobrescrita por variáveis de ambiente', () => {
  const c = lerConfig({});
  assert.equal(c.latencia.limiteSegundos, 2);
  assert.equal(c.latencia.sustentadaMs, 5 * MIN);
  assert.equal(c.cache.limiteBaixo, 0.3);
  assert.equal(c.cache.limiteAlto, 0.8);
  assert.equal(c.escala.cpuAltoPct, 70);
  assert.equal(c.escala.cpuBaixoPct, 30);
  assert.equal(c.escala.sustentadaAltaMs, 10 * MIN);
  const demo = lerConfig({ GOV_LATENCIA_SUSTENTADA_S: '20' });
  assert.equal(demo.latencia.sustentadaMs, 20_000);
  assert.throws(() => lerConfig({ GOV_CPU_ALTO_PCT: 'abc' }));
});
