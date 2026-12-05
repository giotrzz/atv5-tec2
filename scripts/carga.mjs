// Gerador de carga multiplataforma (Node 18+): node scripts/carga.mjs [requisicoes=200] [concorrencia=5]
// Envia recomendações variadas (alimenta métricas, cache, traces) e responde convites dos profissionais.
const API = process.env.API_URL ?? 'http://localhost:3000';
const PROJ = process.env.PROJETOS_URL ?? 'http://localhost:3002';
const total = Number(process.argv[2] ?? 200);
const conc = Number(process.argv[3] ?? 5);
const generos = ['animacao', 'documentario', 'publicitario', 'ficcao'];
const papeis = ['DIRETOR', 'EFEITOS_VISUAIS', 'SONOPLASTA'];

async function um(i) {
  // 1 em cada 4 projetos se repete (gera acertos de cache); o resto é único
  const id = i % 4 === 0 ? 'proj-repetido' : `proj-carga-${i}`;
  const projeto = { id, genero: generos[i % generos.length], duracao: 90, orcamento: 60000, prazo: '2026-12-31T00:00:00.000Z', papeisObrigatorios: papeis };
  const r = await fetch(`${API}/recomendacoes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ projeto }) });
  if (!r.ok) return { ok: false };
  const equipe = await r.json();
  await new Promise((res) => setTimeout(res, 500)); // dá tempo ao serviço de projetos registrar
  for (const m of equipe.membros) {
    await fetch(`${PROJ}/projetos/${id}/convites/${m.profissionalId}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ aceito: Math.random() < 0.8 }),
    }).catch(() => {});
  }
  return { ok: true };
}

let proximo = 0, ok = 0, falhas = 0;
await Promise.all(Array.from({ length: conc }, async () => {
  while (proximo < total) { const r = await um(proximo++).catch(() => ({ ok: false })); r.ok ? ok++ : falhas++; }
}));
console.log(`concluído: ${ok} ok, ${falhas} falhas`);
