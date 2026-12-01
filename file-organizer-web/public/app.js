const directoryInput = document.getElementById('directory');
const organizeBtn = document.getElementById('organizeBtn');
const log = document.getElementById('log');
const status = document.getElementById('status');
const resultSection = document.getElementById('resultSection');
const resultPre = document.getElementById('result');
const instructionsInput = document.getElementById('instructions');

// Mostra uma proposta de aprovação com botões. A resposta vai para /organize/approval.
function showApprovalCard(payload) {
  const div = document.createElement('div');
  div.className = 'entry approval';
  const ts = new Date().toLocaleTimeString('pt-BR', { hour12: false });
  const destino = payload.arguments?.from
    ? `${escapeHtml(payload.arguments.from)} → ${escapeHtml(payload.arguments.from.split('/').pop())}`
    : '';
  div.innerHTML = `<span class="time">[${ts}]</span> <b>Aprovação necessária</b><br>` +
    `<span class="tool">${escapeHtml(payload.tool)}</span> ${destino ? `<span class="args">· ${destino}</span>` : ''}<br>` +
    `<span class="args">Argumentos: ${formatArgs(payload.arguments)}</span><br>` +
    `<button type="button" data-decision="allow">Permitir</button> ` +
    `<button type="button" data-decision="deny">Negar</button>`;

  div.querySelectorAll('button').forEach(button => {
    button.addEventListener('click', async () => {
      div.querySelectorAll('button').forEach(b => { b.disabled = true; });
      const decision = button.dataset.decision;
      const label = decision === 'allow' ? 'Permitido' : 'Negado';
      try {
        const response = await fetch('/organize/approval', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: payload.id, decision }),
        });
        if (!response.ok) throw new Error(`Servidor respondeu ${response.status}`);
        div.querySelector('b').textContent = `Aprovação: ${label}`;
      } catch (error) {
        div.querySelector('b').textContent = `Falha ao enviar decisão: ${error.message}`;
      }
    });
  });

  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

function appendLine(kind, payload) {
  const div = document.createElement('div');
  div.className = 'entry ' + kind;
  const ts = new Date().toLocaleTimeString('pt-BR', { hour12: false });

  if (kind === 'tool_started') {
    div.innerHTML = `<span class="time">[${ts}]</span> <span class="tool">▶ ${escapeHtml(payload.tool)}</span>` +
      (payload.arguments ? `<span class="args"> · ${formatArgs(payload.arguments)}</span>` : '');
  } else if (kind === 'tool_finished') {
    div.innerHTML = `<span class="time">[${ts}]</span> <span class="tool">✓ ${escapeHtml(payload.tool)}</span>` +
      `<span class="args"> · finalizado</span>`;
  } else if (kind === 'model_activity') {
    div.innerHTML = `<span class="time">[${ts}]</span> <span class="muted">·· aguardando modelo</span>`;
  } else {
    div.textContent = `[${ts}] ${JSON.stringify(payload)}`;
  }

  log.appendChild(div);
  log.scrollTop = log.scrollHeight;
}

function formatArgs(args) {
  if (!args || typeof args !== 'object') return '';
  const parts = [];
  for (const [key, value] of Object.entries(args)) {
    parts.push(`${key}=${escapeHtml(String(value))}`);
  }
  return '{' + parts.join(', ') + '}';
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function setStatus(text, kind = 'info') {
  status.textContent = text;
  status.className = 'status ' + kind;
}

function showResult(text) {
  resultSection.style.display = 'block';
  resultPre.textContent = text;
}

organizeBtn.addEventListener('click', async () => {
  const directory = directoryInput.value.trim();
  log.innerHTML = '';
  resultSection.style.display = 'none';
  setStatus('Iniciando organização...', 'info');
  organizeBtn.disabled = true;
  organizeBtn.textContent = 'Organizando...';

  try {
    const response = await fetch('/organize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directory, instructions: instructionsInput.value }),
    });

    if (!response.ok || !response.body) {
      const err = await response.text().catch(() => '');
      throw new Error(`Servidor respondeu ${response.status}: ${err}`);
    }

    // Lê o fluxo de eventos enviados pelo servidor (text/event-stream).
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Separa eventos completos (terminados em linha em branco).
      let eventIndex;
      while ((eventIndex = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, eventIndex);
        buffer = buffer.slice(eventIndex + 2);
        if (!block.trim()) continue;

        let eventName = null;
        let dataPayload = null;
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) eventName = line.slice(7);
          else if (line.startsWith('data: ')) {
            try { dataPayload = JSON.parse(line.slice(6)); }
            catch { dataPayload = line.slice(6); }
          }
        }

        if (eventName === 'activity') appendLine(dataPayload.kind || 'activity', dataPayload);
        else if (eventName === 'approval') showApprovalCard(dataPayload);
        else if (eventName === 'result') {
          const foiSucesso = dataPayload && dataPayload.status === 'completed';
          setStatus(foiSucesso ? 'Organização concluída.' : 'Organização falhou.', foiSucesso ? 'ok' : 'error');
          const payload = dataPayload;
          if (payload && payload.status === 'completed') {
            setStatus('Organização concluída.', 'ok');
            showResult(payload.summary);
          } else {
            setStatus(`Organização falhou. Status: ${payload?.status}. Detalhes: ${payload?.summary}`, 'error');
            console.log('Resultado recebido:', payload);
            showResult(payload?.summary ?? '');
          }
        } else if (eventName === 'error') {
          setStatus('Erro: ' + (dataPayload.error || dataPayload), 'error');
          throw new Error(dataPayload.error || String(dataPayload));
        }
      }
    }

    setStatus('Conexão encerrada.', 'info');
  } catch (error) {
    setStatus('Erro: ' + error.message, 'error');
    appendLine('error', { message: error.message });
  } finally {
    organizeBtn.disabled = false;
    organizeBtn.textContent = 'Organizar';
  }
});
