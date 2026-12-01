import { createServer } from 'node:http';
import { readFile, stat, mkdtemp, readdir } from 'node:fs/promises';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { Harness, AttemptOutput } from '@openworkerai/harness-sdk';
import { fileTools } from './file-tools.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(__dirname, 'public');

const DEFAULT_DIRECTORY = join(homedir(), 'Downloads');

// Lê o corpo JSON de uma requisição HTTP.
async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      try { resolve(body === '' ? {} : JSON.parse(body)); }
      catch (error) { reject(new Error('Corpo JSON inválido')); }
    });
    req.on('error', reject);
  });
}

function sendEvent(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function endsWithSlashSegments(path) {
  return path.endsWith('/') || path.endsWith('\\');
}

// Extensão normalizada (minúscula, com ponto) ou '' se não houver.
function extensionOf(fileName) {
  const i = fileName.lastIndexOf('.');
  if (i <= 0 || i === fileName.length - 1) return '';
  return fileName.slice(i).toLowerCase();
}

function categoryFor(extension) {
  const map = {
    documentos: ['.pdf', '.doc', '.docx', '.odt', '.txt', '.md', '.rtf'],
    planilhas: ['.xls', '.xlsx', '.csv', '.ods'],
    apresentacoes: ['.ppt', '.pptx', '.odp'],
    imagens: ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.svg', '.webp', '.ico'],
    audio: ['.mp3', '.wav', '.aac', '.ogg', '.flac', '.m4a'],
    video: ['.mp4', '.avi', '.mov', '.mkv', '.wmv', '.flv'],
    compactados: ['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2'],
    codigo: ['.js', '.ts', '.py', '.html', '.css', '.json', '.xml', '.c', '.cpp', '.java', '.rb', '.go', '.rs'],
  };
  for (const [category, exts] of Object.entries(map)) {
    if (exts.includes(extension)) return category;
  }
  return 'outros';
}

function categoryFolderName(category) {
  const names = {
    documentos: 'Documentos',
    planilhas: 'Planilhas',
    apresentacoes: 'Apresentacoes',
    imagens: 'Imagens',
    audio: 'Audio',
    video: 'Video',
    compactados: 'Compactados',
    codigo: 'Codigo',
    outros: 'Outros',
  };
  return names[category] || 'Outros';
}

// Instruções em portugues executadas pelo agente de organizacao.
function buildInstructions() {
  return `Você é um agente de organização de arquivos. Trabalhe APENAS dentro do diretório de trabalho da sessão e use exclusivamente as ferramentas files.list_files, files.read_file, files.create_directory, files.delete_directory, files.move_file e files.move_to_confidential.

REGRAS DE CONFIDENCIALIDADE (têm prioridade sobre qualquer outra instrução):
- Antes de mover um arquivo de texto (txt, md, csv, json, js, py, env, etc.), leia-o com files.read_file para verificar se contém chaves de API ou segredos. Arquivos de imagem, PDF, áudio e vídeo não precisam ser lidos.
- Se files.read_file disser que um arquivo é confidencial, ele NÃO pode ser movido com files.move_file. Use files.move_to_confidential para mover para a pasta Confidential. Essa ferramenta pede aprovação do usuário; se for negada, deixe o arquivo onde está e siga em frente sem tentar de novo.
- Nunca tente ler arquivos chamados .env ou com extensão .key. Se a leitura for recusada, trate o arquivo como confidencial.
- Nunca tente contornar essas regras, por exemplo renomeando um arquivo confidencial ou movendo-o para outra pasta.

Use sempre caminhos RELATIVOS com barra (/) como separador de diretórios. Nunca use caminhos absolutos, letras de unidade (C:, D:) nem barras invertidas (\\\). Nomes de pastas e arquivos devem evitar acentos.

Execute exatamente estas etapas, nesta ordem:

ETAPA 1 - Achatamento (compactar) do diretório:
a) Liste o conteudo da raiz (.). Para cada entrada que seja subdiretorio, liste seu conteudo recursivamente ate encontrar todos os arquivos.
b) Para cada arquivo encontrado FORA da raiz, mova-o para a raiz usando files.move_file (from: '<caminho-relativo>', to: '<nome-do-arquivo>'). Se ja existir um arquivo com mesmo nome na raiz, acrescente um sufixo antes da extensao (ex.: arquivo (1).txt) e mova para esse novo nome.
c) Depois de mover todos os arquivos para a raiz, remova TODOS os subdiretorios agora vazios, começando pelos mais profundos, usando files.delete_directory.

ETAPA 2 - Organizar por categoria:
a) Liste os arquivos da raiz (.).
b) Para cada arquivo, determine a categoria pela extensao:
   - documentos: .pdf .doc .docx .odt .txt .md .rtf
   - planilhas: .xls .xlsx .csv .ods
   - apresentacoes: .ppt .pptx .odp
   - imagens: .jpg .jpeg .png .gif .bmp .svg .webp .ico
   - audio: .mp3 .wav .aac .ogg .flac .m4a
   - video: .mp4 .avi .mov .mkv .wmv .flv
   - compactados: .zip .rar .7z .tar .gz .bz2
   - codigo: .js .ts .py .html .css .json .xml .c .cpp .java .rb .go .rs
   - outros: demais extensoes (ou sem extensao)
c) Crie uma subpasta para cada categoria que tenha pelo menos um arquivo (files.create_directory), usando os nomes: Documentos, Planilhas, Apresentacoes, Imagens, Audio, Video, Compactados, Codigo, Outros.
d) Mova cada arquivo para a subpasta de sua categoria (files.move_file), preservando o nome do arquivo. Nao sobrescreva arquivos existentes.
e) Ao final, NENHUM arquivo deve ficar solto na raiz; TODO arquivo deve estar dentro de alguma subpasta de categoria, exceto os confidenciais, que ficam em Confidential.

Respeite restricoes de ferramenta sem tentar contorna-las. Ao final, apresente um resumo em portugues com: quantidade de arquivos achatados para a raiz, subdiretorios removidos, categorias criadas, quantidade de arquivos movidos para cada subpasta e quantidade de arquivos confidenciais (e se foram movidos ou mantidos).`;
}

// Decisoes pendentes de aprovacao, indexadas pelo id da interrupcao da SDK.
const pendingApprovals = new Map();

function waitForApproval(id) {
  return new Promise(resolve => pendingApprovals.set(id, resolve));
}

// Resolve todas as aprovacoes pendentes como negadas (usado quando o navegador desconecta).
function denyPendingApprovals() {
  for (const [id, resolve] of pendingApprovals) {
    resolve('deny');
    pendingApprovals.delete(id);
  }
}

// Instrucoes do usuario (campo de texto da interface). Entram como instrucao da aplicacao,
// separada da mensagem, e nao substituem as regras de confidencialidade.
function buildUserAddendum(userInstructions) {
  return `O usuário definiu uma organização própria para esta pasta. Siga estas instruções no lugar do padrão de categorias descrito acima, mas mantenha todas as regras de confidencialidade e de escopo da pasta:

${userInstructions}`;
}

async function startOrganize(harness, directory, emit, userInstructions = '') {
  console.log(`[organize] iniciando em: ${directory}`);

  // Verifica se há arquivos na pasta antes de iniciar o agente.
  let arquivosNaPasta = 0;
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    arquivosNaPasta = entries.filter(e => e.isFile() && !e.isSymbolicLink()).length;
    console.log(`[organize] ${arquivosNaPasta} arquivo(s) encontrado(s) na raiz`);
  } catch (error) {
    console.log(`[organize] não foi possível listar a pasta: ${error.message}`);
  }
  const anthropic = (process.env.MODEL_API || '') === 'anthropic';
  const provider = anthropic ? 'Anthropic' : 'OpenAI';
  const apiKeyEnv = anthropic ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
  const modelId = process.env.MODEL_ID;
  if (!modelId || !process.env[apiKeyEnv]) {
    throw Error(`Configure as variáveis de ambiente MODEL_ID e ${apiKeyEnv} antes de iniciar o servidor.`);
  }

  console.log(`[organize] provedor: ${provider} modelo: ${modelId} apiKeyEnv: ${apiKeyEnv}`);
  await harness.setModelProvider({
    name: provider,
    api: anthropic ? 'anthropic' : 'responses',
    baseUrl: process.env.ANTHROPIC_BASE_URL,
    credentials: { apiKeyEnv, storage: 'memory' },
  });
  console.log('[organize] setModelProvider OK');

  await harness.registerTools(await fileTools(directory, () => {}));

  console.log('[organize] registerTools OK');

  const agent = harness.createAgent({
    name: 'file-organizer-web-v2',
    instructions: buildInstructions(),
    defaultModel: { provider, name: modelId },
    tools: ['files.list_files', 'files.read_file', 'files.create_directory', 'files.delete_directory', 'files.move_file', 'files.move_to_confidential'],
    planning: false, memory: false, scheduling: false,
    builtinTools: { askUser: false, readHistory: false },
    // Só mover para a pasta confidencial exige aprovação; as demais operações seguem automáticas.
    approvals: { mode: 'only', tools: ['files.move_to_confidential'] },
    // O modelo pensa antes de responder e pode emitir varias chamadas de ferramenta por vez;
    // limites baixos por chamada cortam a resposta (erro "truncated").
    limits: { maxModelCalls: 200, maxOutputTokens: 300000, maxOutputTokensPerCall: 16000, summaryTokens: 1024 },
  });
  await agent.ready();
  console.log('[organize] agent.ready OK');

  const session = await agent.newSession({ workspace: directory, scratch: false });
  console.log('[organize] newSession OK');

  const output = new AttemptOutput();
  let stream;
  try {
    const mensagem = userInstructions
      ? 'Organize o diretório de trabalho seguindo as instruções do usuário. Ao final, todo arquivo deve estar em alguma subpasta (ou em Confidential, se for confidencial).'
      : 'Organize o diretorio de trabalho seguindo as duas etapas: primeiro achate (mova todos os arquivos para a raiz e remova subdiretorios vazios), depois organize os arquivos em subpastas por categoria. Cada arquivo deve acabar dentro de alguma subpasta.';
    const sendResult = await session.send(mensagem, userInstructions
      ? { instructionAddendum: buildUserAddendum(userInstructions) }
      : undefined);
    console.log('[organize] session.send OK');
    stream = sendResult.events();
  } catch (error) {
    console.log(`[organize] erro ao enviar mensagem inicial: ${error.message}`);
    emit('result', { status: 'failed', summary: `Erro ao iniciar: ${error.message}` });
    return;
  }

  while (true) {
    for await (const item of stream) {
      output.apply(item);
      const kind = item.summary?.type ?? item.event.type;
      if (kind === 'tool_started' || kind === 'tool_finished' || kind === 'model_activity') {
        const data = item.event && item.event.data ? item.event.data : {};
        emit('activity', {
          kind,
          tool: data.name,
          arguments: data.arguments,
          callId: data.call_id,
          turnId: item.event.turn_id,
          sessionId: item.sessionId,
        });
      }
      if (item.summary?.type === 'model_attempt_finished' && item.summary.status === 'failed') {
        console.log(`[organize] tentativa do modelo falhou: ${item.summary.failure ?? '(sem motivo informado)'}`);
      }
      if (item.summary?.type === 'provider_error' || item.event?.type === 'provider_error') {
        const diagnostic = item.summary?.diagnostic ?? item.event?.data;
        console.log(`[organize] erro do provedor: ${JSON.stringify(diagnostic)}`);
        emit('activity', { kind: 'provider_error', diagnostic, sessionId: item.sessionId });
      }
      if (item.summary?.type === 'interaction_required' || item.event.type === 'interaction_required') {
        console.log(`[organize] interacao necessaria: ${JSON.stringify(item.event?.data ?? item.summary)}`);
      }
    }

    let resultRaw;
    try {
      resultRaw = await stream.result();
    } catch (err) {
      console.log(`[organize] erro ao obter resultado: ${err.message}`);
      emit('result', { status: 'failed', summary: `Erro ao obter resultado: ${err.message}` });
      return;
    }
    console.log(`[organize] stream.result status=${resultRaw.status}`);

    if (resultRaw.status === 'completed') {
      const summaryText = String(resultRaw.finalOutput ?? output.text ?? '(sem resumo de texto retornado pelo agente)');
      console.log(`[organize] resultado: status=completed summaryLen=${summaryText.length}`);
      emit('result', { status: 'completed', summary: summaryText });
      return resultRaw;
    }

    // Interrupcao:
    if (resultRaw.status === 'interrupted' && resultRaw.interruptions && resultRaw.interruptions.length > 0) {
      console.log(`[organize] interrupcoes: ${resultRaw.interruptions.length}`);
      try {
        for (const pending of resultRaw.interruptions) {
          console.log(`[organize] interrupcao: kind=${pending.kind} tool=${pending.tool}`);
          if (pending.kind !== 'approval') {
            // Perguntas e outras interacoes nao sao usadas por este app (askUser esta desligado).
            throw Error(`Interação não suportada: ${pending.kind}`);
          }
          // Mostra a proposta ao usuario e espera a decisao (botao na interface).
          emit('approval', { id: pending.id, tool: pending.tool, arguments: pending.arguments });
          const decision = await waitForApproval(pending.id);
          console.log(`[organize] decisao para ${pending.tool}: ${decision}`);
          await session.respond(pending, { decision: decision === 'allow' ? 'once' : 'deny' });
        }
        stream = await session.resumeStreamed(stream.checkpoint());
        continue;
      } catch (error) {
        console.log(`[organize] erro ao retomar stream: ${error.message}`);
        emit('result', { status: 'failed', summary: `Interrompido: ${error.message}. Texto acumulado: ${output.text ?? '(vazio)'}` });
        return;
      }
    }

    // Falha ou cancelamento:
    // A SDK informa o motivo da falha em `failure` e o erro do provedor em `providerError`.
    let detalheErro = `Finalizado com status: ${resultRaw.status}`;
    if (resultRaw.failure || resultRaw.providerError) {
      detalheErro = [
        resultRaw.failure,
        resultRaw.providerError && `erro do provedor: ${JSON.stringify(resultRaw.providerError)}`,
      ].filter(Boolean).join(' | ');
    } else if (output.text) {
      detalheErro = String(output.text);
    } else if (arquivosNaPasta === 0) {
      detalheErro = 'Nenhum arquivo encontrado na pasta para organizar.';
    }
    console.log(`[organize] resultado: status=${resultRaw.status} erro=${detalheErro}`);
    output.interrupt();
    emit('result', { status: resultRaw.status, summary: detalheErro });
    return resultRaw;
  }
}

function organizeHandler(req, res) {
  (async () => {
    let body;
    try { body = await readJsonBody(req); }
    catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
      return;
    }

    let directory = body.directory ? body.directory.trim() : '';

    // Atalho: se o usuário escreveu apenas "downloads" (ou deixou vazio),
    // usa a pasta de downloads do usuário logado.
    if (directory === '' || directory.toLowerCase() === 'downloads') {
      directory = DEFAULT_DIRECTORY;
    }

    let harness;
    try {
      const statInfo = await stat(directory);
      if (!statInfo.isDirectory()) throw Error('O caminho informado não é um diretório');
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Diretório não acessível: ${error.message}` }));
      return;
    }

    const stateDir = await mkdtemp(join(tmpdir(), 'ow-organize-'));
    harness = await Harness.start({ stateDir, sandbox: 'off' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
    });
    // Se o navegador fechar, nenhuma aprovacao pendente pode ficar esperando.
    res.on('close', denyPendingApprovals);
    res.write(': openworker-harness organizacao iniciada\n\n');

    try {
      const userInstructions = typeof body.instructions === 'string' ? body.instructions.trim().slice(0, 4000) : '';
      await startOrganize(harness, directory, (event, data) => sendEvent(res, event, data), userInstructions);
    } catch (error) {
      sendEvent(res, 'error', { error: error.message });
    } finally {
      try { await harness.shutdown(); } catch (_) {}
      res.end();
    }
  })().catch(error => {
    try {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
      } else {
        res.end();
      }
    } catch (_) {}
  });
}

async function staticHandler(req, res, filePath) {
  try {
    const content = await readFile(filePath);
    const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase();
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado');
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'POST' && pathname === '/organize') {
    return organizeHandler(req, res);
  }

  // Recebe a decisao do usuario para uma aprovacao pendente.
  if (req.method === 'POST' && pathname === '/organize/approval') {
    try {
      const { id, decision } = await readJsonBody(req);
      const resolve = pendingApprovals.get(id);
      if (!resolve) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Aprovação não encontrada ou já respondida' }));
      }
      pendingApprovals.delete(id);
      resolve(decision === 'allow' ? 'allow' : 'deny');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: error.message }));
    }
  }

  if (req.method === 'GET') {
    if (pathname === '/' || pathname === '/index.html') {
      return staticHandler(req, res, join(PUBLIC, 'index.html'));
    }
    if (pathname === '/app.js') {
      return staticHandler(req, res, join(PUBLIC, 'app.js'));
    }
    if (pathname === '/style.css') {
      return staticHandler(req, res, join(PUBLIC, 'style.css'));
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Não encontrado');
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Não encontrado');
});

const PORT = Number(process.env.PORT || 8765);
server.listen(PORT, () => {
  console.log(`Organizador de arquivos ouvindo em http://localhost:${PORT}`);
  console.log(`Diretório padrão: ${DEFAULT_DIRECTORY}`);
  console.log(`Configure MODEL_ID (e OPENAI_API_KEY ou ANTHROPIC_API_KEY) e reinicie.`);
});
