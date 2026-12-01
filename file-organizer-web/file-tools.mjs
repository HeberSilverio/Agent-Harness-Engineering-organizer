import { lstat, realpath, readdir, readFile, mkdir, rmdir, link, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve, relative, sep, basename } from 'node:path';

// Pasta usada para arquivos confidenciais. Só é alimentada por move_to_confidential,
// que exige aprovação humana antes de executar.
export const CONFIDENTIAL_DIR = 'Confidential';

// Padrões de chaves de API comuns. Não são exaustivos: são uma barreira de segurança,
// não um scanner completo de segredos.
export const API_KEY_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g,                       // Anthropic
  /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g,                 // OpenAI e provedores compatíveis (ex.: Moonshot)
  /AKIA[0-9A-Z]{16}/g,                                // AWS access key id
  /AIza[0-9A-Za-z_-]{35}/g,                           // Google API key
  /gh[pousr]_[A-Za-z0-9]{36,}/g,                      // GitHub token
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,                    // Slack token
  /(?:api[_-]?key|secret|token|password|senha)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-.]{16,}/gi, // atribuições genéricas
];

// Nomes que nunca podem ser lidos pelo agente.
export function isBlockedFileName(name) {
  return name === '.env' || name.startsWith('.env.') || name.endsWith('.key');
}

// Devolve o texto com as chaves substituídas e quantas foram encontradas.
export function maskApiKeys(text) {
  let count = 0;
  let masked = text;
  for (const pattern of API_KEY_PATTERNS) {
    masked = masked.replace(pattern, () => { count++; return '[CHAVE_OCULTADA]'; });
  }
  return { masked, count };
}

// Escopo de arquivos para o diretório de trabalho do organizador.
// Não é isolamento de SO: nenhum outro processo deve substituir entradas do diretório concorrentemente.
export async function fileTools(directory, activity = () => {}) {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw Error('Expected a directory');

  // Arquivos classificados como confidenciais nesta execução (caminhos relativos, NFC).
  const confidential = new Set();
  const keyOf = absolute => relative(root, absolute).normalize('NFC');
  const isConfidentialPath = relativePath => {
    const first = relativePath.split(sep)[0];
    return first === CONFIDENTIAL_DIR;
  };

  async function scoped(value, { missingLeaf = false } = {}) {
    if (typeof value !== 'string' || !value || value.includes('\0') ||
        isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.includes('\\') ||
        value.split('/').some(part => part === '..' || part === ''))
      throw Error('Use a relative path inside the working directory');
    const path = resolve(root, value);
    const rel = relative(root, path);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Error('Outside working directory');
    const parts = rel ? rel.split(sep) : [];
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      const parent = current;
      current = join(parent, parts[i]);
      try {
        let stat;
        try {
          stat = await lstat(current);
        } catch (error) {
          // Nomes com acento podem chegar do modelo em outra forma Unicode (NFC/NFD).
          const match = error.code === 'ENOENT' ? await sameNameIgnoringUnicodeForm(parent, parts[i]) : null;
          if (!match) throw error;
          current = join(parent, match);
          stat = await lstat(current);
        }
        if (stat.isSymbolicLink()) throw Error('Symlinks are not allowed');
        if (i < parts.length - 1 && !stat.isDirectory()) throw Error('Parent is not a directory');
      } catch (error) {
        if (error.code === 'ENOENT' && missingLeaf && i === parts.length - 1) return current;
        throw error;
      }
    }
    return current;
  }
  async function sameNameIgnoringUnicodeForm(parent, name) {
    const wanted = name.normalize('NFC');
    const names = await readdir(parent).catch(() => []);
    return names.find(entry => entry.normalize('NFC') === wanted) ?? null;
  }
  const schema = properties => ({ type: 'object', properties,
    required: Object.keys(properties), additionalProperties: false });
  const string = { type: 'string' };
  const tool = (name, description, inputSchema, execute) => ({ description, inputSchema,
    async execute(args, context) {
      context.signal.throwIfAborted();
      if (await realpath(context.workspace) !== root) throw Error('Wrong workspace');
      activity({ phase: 'callback', name: `files.${name}`, args,
        sessionId: context.sessionId, turnId: context.turnId, callId: context.callId });
      await context.progress(`Running files.${name}`);
      // Erros de arquivo voltam para o modelo como resultado, em vez de derrubar
      // a execução inteira: assim ele pode listar a pasta e tentar de outro jeito.
      try {
        return await execute(args);
      } catch (error) {
        const message = String(error.message ?? error);
        console.log(`[files.${name}] erro: ${message} args=${JSON.stringify(args)}`);
        return { ok: false, error: message };
      }
    },
  });
  return { namespace: 'files', tools: {
    list_files: tool('list_files', 'List one directory inside the working directory. Use . for its root. Each entry has name, directory flag, size in bytes and modified (ISO date of last modification).',
      schema({ path: string }), async ({ path }) => {
        const dir = await scoped(path);
        const entries = await readdir(dir, { withFileTypes: true });
        if (entries.length > 1000) throw Error('Directory has too many entries (max 1000)');
        const visible = entries.filter(e => !e.isSymbolicLink());
        return Promise.all(visible.map(async e => {
          const stat = await lstat(join(dir, e.name));
          return { name: e.name, directory: e.isDirectory(), size: stat.size,
            modified: stat.mtime.toISOString() };
        }));
      }),
    read_file: tool('read_file', 'Read a UTF-8 file, at most 64 KiB. Files named .env or ending in .key are refused. If the file contains API keys, they are masked and the file is marked confidential.',
      schema({ path: string }), async ({ path }) => {
        const file = await scoped(path);
        const relativePath = keyOf(file);
        if (isBlockedFileName(basename(file))) {
          confidential.add(relativePath);
          throw Error('Leitura bloqueada: arquivos .env e .key não podem ser lidos. Classifique-o como confidencial e não tente ler de novo.');
        }
        const stat = await lstat(file);
        if (!stat.isFile() || stat.size > 65536) throw Error('Expected a small regular file');
        const raw = await readFile(file, 'utf8');
        const { masked, count } = maskApiKeys(raw);
        if (count > 0) confidential.add(relativePath);
        return {
          text: masked,
          confidential: count > 0,
          keysMasked: count,
          note: count > 0
            ? 'Chaves de API foram ocultadas. Este arquivo é confidencial: use files.move_to_confidential se precisar movê-lo.'
            : undefined,
        };
      }),
    create_directory: tool('create_directory', 'Create one subdirectory.',
      schema({ path: string }), async ({ path }) => {
        await mkdir(await scoped(path, { missingLeaf: true }));
        return { created: path };
      }),
    delete_directory: tool('delete_directory', 'Remove an empty subdirectory only.',
      schema({ path: string }), async ({ path }) => {
        const target = await scoped(path);
        if (target === root) throw Error('Cannot remove the working root');
        await rmdir(target);
        return { removed: path };
      }),
    move_file: tool('move_file', 'Move one regular file without overwriting another file. Confidential files cannot be moved with this tool; use move_to_confidential instead.',
      schema({ from: string, to: string }), async ({ from, to }) => {
        if (to.split('/')[0] === CONFIDENTIAL_DIR) throw Error(`Destino reservado: use files.move_to_confidential para a pasta ${CONFIDENTIAL_DIR}.`);
        const source = await scoped(from);
        const destination = await scoped(to, { missingLeaf: true });
        if (confidential.has(keyOf(source))) throw Error('Arquivo confidencial: use files.move_to_confidential (exige aprovação).');
        if (isConfidentialPath(keyOf(destination))) throw Error(`Destino reservado: use files.move_to_confidential para a pasta ${CONFIDENTIAL_DIR}.`);
        if (!(await lstat(source)).isFile()) throw Error('Expected a regular file');
        await link(source, destination);
        try { await unlink(source); }
        catch {
          return { completed: false, destinationCreated: true, sourceRetained: true,
            message: 'Both paths may exist. Inspect them before any retry.' };
        }
        return { moved: { from, to } };
      }),
    // Ferramenta separada e sujeita a aprovação humana (ver server.mjs: approvals mode 'only').
    move_to_confidential: tool('move_to_confidential',
      `Move a file classified as confidential into the ${CONFIDENTIAL_DIR} folder. Only files marked confidential by read_file are accepted. Requires user approval.`,
      schema({ from: string }), async ({ from }) => {
        const source = await scoped(from);
        const sourceKey = keyOf(source);
        if (!confidential.has(sourceKey)) throw Error('Só é possível mover arquivos já classificados como confidenciais.');
        if (!(await lstat(source)).isFile()) throw Error('Expected a regular file');
        await mkdir(join(root, CONFIDENTIAL_DIR), { recursive: true });
        const destination = await scoped(`${CONFIDENTIAL_DIR}/${basename(source)}`, { missingLeaf: true });
        await link(source, destination);
        try { await unlink(source); }
        catch {
          return { completed: false, destinationCreated: true, sourceRetained: true,
            message: 'Both paths may exist. Inspect them before any retry.' };
        }
        confidential.delete(sourceKey);
        return { moved: { from, to: `${CONFIDENTIAL_DIR}/${basename(source)}` } };
      }),
  } };
}
