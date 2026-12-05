import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** Tamanho total (bytes) de um diretório, recursivamente. Diretório inexistente = 0. */
export async function tamanhoDiretorio(diretorio: string): Promise<number> {
  let total = 0;
  let itens;
  try {
    itens = await readdir(diretorio, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const item of itens) {
    const caminho = join(diretorio, item.name);
    try {
      if (item.isDirectory()) total += await tamanhoDiretorio(caminho);
      else if (item.isFile()) total += (await stat(caminho)).size;
    } catch { /* arquivo removido durante a varredura (compactação/rotação) */ }
  }
  return total;
}
