// Todos os limiares vêm do enunciado da ATV5 e podem ser sobrescritos por variáveis GOV_* (útil
// para demonstrações: docker-compose.demo.yml reduz as janelas de minutos para segundos).

export interface Config {
  intervaloAvaliacaoMs: number;
  republicarMs: number;
  latencia: { limiteSegundos: number; sustentadaMs: number; janelaRate: string; reverterAposMs: number; algoritmoRapido: string };
  cache: { limiteBaixo: number; limiteAlto: number; janela: string; minAcessos: number; cooldownMs: number; ttlMinS: number; ttlMaxS: number; maxEntradasMax: number };
  escala: { servicos: string[]; cpuAltoPct: number; cpuBaixoPct: number; sustentadaAltaMs: number; sustentadaBaixaMs: number; maxReplicas: number; janelaRate: string };
  volume: { diretorios: Record<string, string>; limiteBytes: number; crescimentoMaxBytesPorHora: number; intervaloMs: number; cooldownMs: number; restaurarAbaixoDe: number; amostragemMin: number };
  inicial: { cacheTtlSegundos: number; cacheMaxEntradas: number };
}

type Env = Record<string, string | undefined>;
const num = (env: Env, nome: string, padrao: number): number => {
  const v = env[nome];
  if (v === undefined || v.trim() === '') return padrao;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Variável ${nome} inválida: "${v}"`);
  return n;
};
const seg = (env: Env, nome: string, padraoSegundos: number): number => num(env, nome, padraoSegundos) * 1000;

export function lerConfig(env: Env = process.env): Config {
  return {
    intervaloAvaliacaoMs: seg(env, 'GOV_INTERVALO_S', 15),
    republicarMs: seg(env, 'GOV_REPUBLICAR_S', 30),
    latencia: {
      limiteSegundos: num(env, 'GOV_LATENCIA_LIMITE_S', 2),
      sustentadaMs: seg(env, 'GOV_LATENCIA_SUSTENTADA_S', 5 * 60),
      janelaRate: env.GOV_JANELA_RATE ?? '1m',
      reverterAposMs: seg(env, 'GOV_REVERTER_APOS_S', 10 * 60),
      algoritmoRapido: env.GOV_ALGORITMO_RAPIDO ?? 'RegrasOrcamento',
    },
    cache: {
      limiteBaixo: num(env, 'GOV_CACHE_ACERTO_BAIXO', 0.3),
      limiteAlto: num(env, 'GOV_CACHE_ACERTO_ALTO', 0.8),
      janela: env.GOV_CACHE_JANELA ?? '5m',
      minAcessos: num(env, 'GOV_CACHE_MIN_ACESSOS', 20),
      cooldownMs: seg(env, 'GOV_CACHE_COOLDOWN_S', 5 * 60),
      ttlMinS: num(env, 'GOV_CACHE_TTL_MIN_S', 10),
      ttlMaxS: num(env, 'GOV_CACHE_TTL_MAX_S', 3600),
      maxEntradasMax: num(env, 'GOV_CACHE_MAX_ENTRADAS', 10_000),
    },
    escala: {
      servicos: (env.GOV_SERVICOS_ESCALAVEIS ?? 'cinebridge-api,cinebridge-profissionais,cinebridge-projetos,cinebridge-notificacoes')
        .split(',').map((s) => s.trim()).filter(Boolean),
      cpuAltoPct: num(env, 'GOV_CPU_ALTO_PCT', 70),
      cpuBaixoPct: num(env, 'GOV_CPU_BAIXO_PCT', 30),
      sustentadaAltaMs: seg(env, 'GOV_CPU_ALTO_SUSTENTADO_S', 10 * 60),
      sustentadaBaixaMs: seg(env, 'GOV_CPU_BAIXO_SUSTENTADO_S', 10 * 60),
      maxReplicas: num(env, 'GOV_MAX_REPLICAS', 3),
      janelaRate: env.GOV_JANELA_RATE ?? '1m',
    },
    volume: {
      diretorios: { loki: env.GOV_DIR_LOKI ?? '/dados/loki', jaeger: env.GOV_DIR_JAEGER ?? '/dados/jaeger' },
      limiteBytes: num(env, 'GOV_VOLUME_LIMITE_MB', 1024) * 1024 * 1024,
      crescimentoMaxBytesPorHora: num(env, 'GOV_VOLUME_CRESCIMENTO_MB_H', 200) * 1024 * 1024,
      intervaloMs: seg(env, 'GOV_VOLUME_INTERVALO_S', 60),
      cooldownMs: seg(env, 'GOV_VOLUME_COOLDOWN_S', 5 * 60),
      restaurarAbaixoDe: num(env, 'GOV_VOLUME_RESTAURAR_FRACAO', 0.5),
      amostragemMin: num(env, 'GOV_AMOSTRAGEM_MIN', 0.1),
    },
    inicial: {
      cacheTtlSegundos: num(env, 'GOV_CACHE_TTL_INICIAL_S', 60),
      cacheMaxEntradas: num(env, 'GOV_CACHE_MAX_INICIAL', 1000),
    },
  };
}
