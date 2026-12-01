# Organizador de Arquivos (OpenWorker Harness)

Pequeno agente local de organização de arquivos em forma de **aplicativo web**, construído com o SDK OpenWorker Harness (`@openworkerai/harness-sdk@0.1.0-beta.5`).

## Como funciona

O usuário informa um diretório (padrão: `downloads/`, isto é, a pasta Downloads do usuário) e clica em **Organizar**. O agente executa, nesta ordem:

1. **Achatamento (compactar):** move todos os arquivos da pasta e seus subdiretórios para a raiz do diretório; depois remove todos os subdiretórios agora vazios.
2. **Organização por categoria:** examina os arquivos, cria subpastas apropriadas (`Documentos`, `Planilhas`, `Apresentacoes`, `Imagens`, `Audio`, `Video`, `Compactados`, `Codigo`, `Outros`) com base na extensão e move cada arquivo para a subpasta correspondente.

Durante a etapa 2, a interface mostra ao usuário **cada chamada de ferramenta** do agente (nome da ferramenta e argumentos). Ao final, nenhum arquivo fica solto na raiz — todo arquivo fica dentro de alguma subpasta.

Ferramentas do Harness fornecidas ao agente:
- `files.list_files` — listar um diretório
- `files.read_file` — ler um arquivo
- `files.create_directory` — criar um subdiretório
- `files.delete_directory` — remover um subdiretório vazio
- `files.move_file` — mover um arquivo

O agente roda com aprovação desligada (`approvals: { mode: 'never' }`), ou seja, executa as operações automaticamente, enquanto a interface apenas exibe o que está sendo feito.

## Instalação

```sh
cd E:\RepositorioLocalCursos\file-organizer-web
npm install
```

Isso instala `@openworkerai/harness-sdk@0.1.0-beta.5`. O SDK seleciona automaticamente o runtime nativo (`.tgz`) da plataforma atual (win32/x64 etc.) — não é necessário compilador Rust.

## Configuração necessária (variáveis de ambiente)

O agente precisa de um provedor de modelo. Defina antes de iniciar:

- `MODEL_ID`: ID do modelo a usar. Anthropic: `claude-haiku-5-5`, `claude-sonnet-5-5` ou `claude-opus-5-5` (IDs antigos como `claude-haiku-3-5` não existem e fazem a execução terminar com `failed`).
- `MODEL_API`: `openai` (padrão) ou `anthropic`.
- Chave de API correspondente: `OPENAI_API_KEY` ou `ANTHROPIC_API_KEY`.

Exemplo (PowerShell):

```powershell
$env:MODEL_ID='claude-haiku-5-5'
$env:MODEL_API='anthropic'
$env:ANTHROPIC_API_KEY='sk-ant-...'
node server.mjs
```

Exemplo (cmd / Git Bash):

```sh
set MODEL_ID=seu-modelo
set MODEL_API=openai
set OPENAI_API_KEY=...
node server.mjs
```

O servidor escuta em `http://localhost:8765` (ajustável com `PORT`).

## Execução

```sh
node server.mjs
```

Abra `http://localhost:8765` no navegador, informe o diretório (ou deixe vazio para usar `downloads/`) e clique em **Organizar**.

## Segurança / escopo

- As operações de arquivo são confinadas ao diretório informado (não há caminhos absolutos, travessia `..`, symlinks nem shell).
- O agente não recebe ferramenta de shell genérica.
- Trata-se de uma demonstração local de um único usuário; não exponha esse servidor diretamente na internet sem autenticação e controle de acesso.

## Estrutura

- `server.mjs` — servidor HTTP (Node nativo) + API de organização com streaming SSE.
- `file-tools.mjs` — callbacks de sistema de arquivos com escopo (baseado no exemplo do skill).
- `public/index.html`, `public/app.js`, `public/style.css` — frontend.
- `package.json` — dependências e script `start`.

## Instruções do usuário

O campo **"Como você quer a organização?"** aceita instruções livres (ex.: agrupar fotos por ano pela data de modificação e colocar o nome da pasta de pessoa ou lugar no nome de cada foto). Se o campo estiver vazio, vale o padrão por categoria. As regras de confidencialidade continuam valendo mesmo com instruções próprias.

## Arquivos confidenciais e aprovação

- Arquivos chamados `.env` (ou `.env.*`) e com extensão `.key` nunca são lidos pelo agente.
- Arquivos de texto com chaves de API (Anthropic, OpenAI, AWS, Google, GitHub, Slack e atribuições como `api_key=...`) são marcados como confidenciais e as chaves são substituídas por `[CHAVE_OCULTADA]` antes de o modelo ver o conteúdo.
- Mover um arquivo confidencial para a pasta `Confidential` exige aprovação: a interface mostra o pedido com os botões **Permitir** e **Negar**. Se a página for fechada, as aprovações pendentes são negadas.
- Os demais movimentos de arquivo não pedem aprovação.
