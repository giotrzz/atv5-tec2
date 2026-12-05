import { RecomendacaoStrategy } from '../strategies/RecomendacaoStrategy.js';
import { nomeDoAlgoritmo } from '../strategies/nomeAlgoritmo.js';
import { Projeto } from '../domain/entities/Projeto.js';
import { Profissional } from '../domain/entities/Profissional.js';
import { Papel } from '../domain/enums/Papel.js';

/**
 * Mede o tempo de execução real de cada algoritmo de recomendação. Fica na camada mais interna
 * (abaixo do cache): um acerto de cache não conta como execução do algoritmo.
 */
export class RecomendadorInstrumentado implements RecomendacaoStrategy {
  constructor(
    private readonly interno: RecomendacaoStrategy,
    private readonly aoMedir: (algoritmo: string, segundos: number) => void,
  ) {}

  get nome(): string { return nomeDoAlgoritmo(this.interno); }

  recomendar(projeto: Projeto, profissionais: Profissional[]): Map<Papel, Profissional[]> {
    const inicio = performance.now();
    try {
      return this.interno.recomendar(projeto, profissionais);
    } finally {
      this.aoMedir(this.nome, (performance.now() - inicio) / 1000);
    }
  }
}
