import { RecomendacaoStrategy } from './RecomendacaoStrategy.js';

/** Estratégias que envolvem outras (decoradores, instrumentação) expõem o nome do algoritmo real. */
export interface Nomeavel { readonly nome: string }

export function nomeDoAlgoritmo(estrategia: RecomendacaoStrategy): string {
  return (estrategia as Partial<Nomeavel>).nome ?? estrategia.constructor.name;
}
