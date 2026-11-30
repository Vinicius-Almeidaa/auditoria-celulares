(function () {
  'use strict';

  const STORAGE_DEVICES = 'masb_auditoria_devices_v1';
  const STORAGE_API_URL = 'masb_auditoria_gas_url_v1';
  const STORAGE_API_TOKEN = 'masb_auditoria_gas_token_v1';

  const state = {
    devices: [],
    sectors: [],
    brands: [],
    models: [],
    driveUrl: '',
    driveToken: '',
    autoPullPending: false,
    filterStatus: 'pending',
    filterSector: 'TODOS',
    search: '',
    editingId: null,
    isNewDevice: false,
    selectedCamera: ''
  };

  // Scanner state
  const scanner = {
    active: false,
    mode: 'smart', // 'smart' | 'search' | 'imei' | 'imei2' | 'serie'
    stream: null,
    track: null,
    torchOn: false,
    detector: null,
    rafId: null,
    lastCode: '',
    lastCodeAt: 0,
    captured: { imei: '', imei2: '', serie: '' }
  };

  const $ = (id) => document.getElementById(id);

  // ---------- Utilities ----------
  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeText(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  function extractImei15(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    return digits.length >= 15 ? digits.slice(0, 15) : digits;
  }

  function isValidLuhn(numStr) {
    if (!/^\d{15}$/.test(numStr)) return false;
    let sum = 0;
    for (let i = 0; i < 15; i++) {
      let d = parseInt(numStr[i], 10);
      if (i % 2 === 1) {
        d *= 2;
        if (d > 9) d -= 9;
      }
      sum += d;
    }
    return sum % 10 === 0;
  }

  function validateImei(raw) {
    const clean = String(raw || '').trim();
    if (!clean) return { state: 'empty', text: '' };
    const d15 = extractImei15(clean);
    if (d15.length < 15) return { state: 'err', text: `${d15.length}/15 dígitos` };
    if (isValidLuhn(d15)) return { state: 'ok', text: '✓ IMEI válido' };
    return { state: 'err', text: '⚠️ Dígito inválido (confira)' };
  }

  function nowBr() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  let toastTimer = null;
  function showToast(msg, type) {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast' + (type ? ' ' + type : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function beepAndVibrate() {
    try {
      if (navigator.vibrate) navigator.vibrate(70);
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 1180;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      setTimeout(() => {
        osc.stop();
        ctx.close();
      }, 95);
    } catch (_) {}
  }

  // ---------- Persistence ----------
  function loadState() {
    const inv = window.INITIAL_INVENTORY || { sectors: [], brands: [], models: [], devices: [] };
    state.sectors = inv.sectors.slice();
    state.brands = inv.brands.slice();
    state.models = inv.models.slice();

    // Auto-configura URL e Chave do Drive via parâmetros ?api=https://...&token=...
    try {
      const params = new URLSearchParams(window.location.search);
      const apiParam = params.get('api');
      const tokenParam = params.get('token');
      let configuredViaUrl = false;
      if (apiParam && apiParam.startsWith('https://script.google.com/')) {
        localStorage.setItem(STORAGE_API_URL, apiParam.trim());
        configuredViaUrl = true;
      }
      if (tokenParam) {
        localStorage.setItem(STORAGE_API_TOKEN, tokenParam.trim());
        configuredViaUrl = true;
      }
      if (configuredViaUrl) {
        window.history.replaceState({}, document.title, window.location.pathname);
        state.autoPullPending = true;
      }
    } catch (_) {}

    state.driveUrl = (localStorage.getItem(STORAGE_API_URL) || '').trim();
    state.driveToken = (localStorage.getItem(STORAGE_API_TOKEN) || '').trim();

    const saved = localStorage.getItem(STORAGE_DEVICES);
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          state.devices = parsed;
          refreshDynamicLists();
          return;
        }
      } catch (_) {}
    }

    state.devices = inv.devices.map((d) => Object.assign({}, d));
    if (state.devices.length > 0) {
      saveDevices();
    } else if (state.driveUrl) {
      state.autoPullPending = true;
    }
  }

  function saveDevices() {
    try {
      localStorage.setItem(STORAGE_DEVICES, JSON.stringify(state.devices));
    } catch (_) {
      showToast('Aviso: armazenamento local cheio.', 'warn');
    }
    refreshDynamicLists();
  }

  function refreshDynamicLists() {
    const sSet = new Set(state.sectors);
    state.devices.forEach((d) => {
      if (d.setor) sSet.add(d.setor.toUpperCase());
    });
    state.sectors = Array.from(sSet).sort((a, b) => a.localeCompare(b, 'pt-BR'));
  }

  // ---------- Rendering ----------
  function hasMissingData(d) {
    if (d.status === 'PESSOAL' || d.status === 'DESATIVADO') return false;
    return !d.modelo || !d.imei || !d.serie || !d.camera;
  }

  function getFilteredDevices() {
    const q = normalizeText(state.search);
    return state.devices.filter((d) => {
      if (state.filterSector !== 'TODOS' && d.setor !== state.filterSector) return false;

      if (state.filterStatus === 'pending') {
        if (d.status === 'PESSOAL' || d.auditado) return false;
      } else if (state.filterStatus === 'audited') {
        if (!d.auditado) return false;
      } else if (state.filterStatus === 'missing') {
        if (!hasMissingData(d)) return false;
      } else if (state.filterStatus === 'personal') {
        if (d.status !== 'PESSOAL') return false;
      }

      if (q) {
        const hay = normalizeText(
          `${d.numero} ${d.nome} ${d.nomeCompleto} ${d.setor} ${d.marca} ${d.modelo} ${d.imei} ${d.imei2} ${d.serie} ${d.cel} ${d.ramal}`
        );
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderTopStatus() {
    const corp = state.devices.filter((d) => d.status !== 'PESSOAL');
    const auditedCount = corp.filter((d) => d.auditado).length;
    const total = corp.length;
    const pct = total ? Math.round((auditedCount / total) * 100) : 0;

    $('progressText').textContent = `${auditedCount} de ${total} corporativos conferidos`;
    $('progressPct').textContent = `${pct}%`;
    $('progressFill').style.width = `${pct}%`;

    const dot = $('driveDot');
    dot.className = 'drive-dot';
    if (state.driveUrl) {
      dot.classList.add(navigator.onLine ? 'connected' : 'offline');
    }

    const pendingSync = state.devices.filter((d) => d.syncStatus === 'pending').length;
    const offlineBanner = $('offlineBanner');
    if (pendingSync > 0) {
      $('offlineBannerText').textContent = `⏳ ${pendingSync} registro(s) aguardando envio ao Drive`;
      offlineBanner.classList.remove('hidden');
    } else {
      offlineBanner.classList.add('hidden');
    }

    const setupBanner = $('setupHintBanner');
    if (!state.driveUrl) {
      setupBanner.classList.remove('hidden');
    } else {
      setupBanner.classList.add('hidden');
    }
  }

  function renderSectors() {
    const strip = $('sectorStrip');
    const counts = {};
    let totalPending = 0;

    state.devices.forEach((d) => {
      if (d.status === 'PESSOAL') return;
      const s = d.setor || 'SEM SETOR';
      if (!counts[s]) counts[s] = { total: 0, pending: 0 };
      counts[s].total++;
      if (!d.auditado) {
        counts[s].pending++;
        totalPending++;
      }
    });

    const allSectors = ['TODOS'].concat(state.sectors);
    strip.innerHTML = allSectors
      .map((sec) => {
        const active = state.filterSector === sec ? ' active' : '';
        if (sec === 'TODOS') {
          return `<button type="button" class="sector-pill${active}" data-sector="TODOS">TODOS <span class="cnt">${totalPending}</span></button>`;
        }
        const c = counts[sec] || { total: 0, pending: 0 };
        const doneClass = c.total > 0 && c.pending === 0 ? ' done-sector' : '';
        const labelCount = c.pending === 0 && c.total > 0 ? '✓' : c.pending;
        return `<button type="button" class="sector-pill${active}${doneClass}" data-sector="${escapeHtml(sec)}">${escapeHtml(sec)} <span class="cnt">${labelCount}</span></button>`;
      })
      .join('');
  }

  function renderCameraBadge(cam) {
    if (!cam) return `<span class="badge warn">❓ Conferir câmera</span>`;
    if (cam.startsWith('Aberta')) return `<span class="badge danger">📷 Aberta</span>`;
    if (cam.startsWith('Bloqueada')) return `<span class="badge ok">🔒 Bloqueada</span>`;
    if (cam.startsWith('Sem')) return `<span class="badge">🚫 Sem Câmera</span>`;
    return `<span class="badge warn">⏳ ${escapeHtml(cam)}</span>`;
  }

  function renderSyncBadge(d) {
    if (d.syncStatus === 'synced') return `<span class="badge ok">☁️ Drive</span>`;
    if (d.syncStatus === 'pending') return `<span class="badge warn">⏳ Fila</span>`;
    if (d.auditado) return `<span class="badge">✓ Local</span>`;
    return '';
  }

  function renderList() {
    renderTopStatus();
    renderSectors();

    const list = $('deviceList');
    const items = getFilteredDevices();

    if (state.devices.length === 0) {
      list.innerHTML = `
        <div class="empty-state">
          <div style="font-size:38px;margin-bottom:8px;">☁️</div>
          <div style="font-size:16px;color:#0f172a;margin-bottom:6px;"><strong>Conecte sua planilha do Google Drive</strong></div>
          <div style="margin-bottom:14px;">Por segurança, nenhum dado corporativo fica salvo neste site. Conecte sua planilha para carregar os celulares e trabalhar até offline.</div>
          <div style="display:flex;flex-direction:column;gap:8px;max-width:300px;margin:0 auto;">
            <button type="button" id="btnEmptyConnect">⚙️ Conectar Google Drive</button>
            <button type="button" id="btnEmptyAdd" style="background:#e2e8f0;color:#0f172a;">+ Cadastrar Aparelho Manualmente</button>
          </div>
        </div>`;
      const btnConn = $('btnEmptyConnect');
      if (btnConn) btnConn.addEventListener('click', openSettingsModal);
      const btnAdd = $('btnEmptyAdd');
      if (btnAdd) btnAdd.addEventListener('click', () => openNewDeviceModal(''));
      return;
    }

    if (items.length === 0) {
      list.innerHTML = `
        <div class="empty-state">
          <div style="font-size:32px;margin-bottom:6px;">📱</div>
          <div><strong>Nenhum aparelho encontrado</strong> neste filtro.</div>
          <button type="button" id="btnEmptyAdd">+ Cadastrar Novo Aparelho</button>
        </div>`;
      const btnAdd = $('btnEmptyAdd');
      if (btnAdd) btnAdd.addEventListener('click', () => openNewDeviceModal(state.search));
      return;
    }

    list.innerHTML = items
      .map((d) => {
        let cardCls = 'card';
        if (d.syncStatus === 'pending') cardCls += ' pending-sync';
        else if (d.camera && d.camera.startsWith('Aberta')) cardCls += ' cam-open';
        else if (d.auditado) cardCls += ' audited';

        const modelText = [d.marca, d.modelo].filter(Boolean).join(' ') || '';
        const imeiCheck = validateImei(d.imei);

        return `
        <article class="${cardCls}" data-id="${escapeHtml(d.id)}">
          <div class="card-top">
            <div>
              <div class="card-name">
                ${d.numero ? `<span class="card-num">#${escapeHtml(d.numero)}</span>` : ''}
                ${escapeHtml(d.nome || 'Sem responsável')}
              </div>
              <div class="card-sub">
                ${d.cel ? `📞 ${escapeHtml(d.cel)}` : 'Sem linha'}
                ${d.ramal ? ` · Ramal ${escapeHtml(d.ramal)}` : ''}
              </div>
            </div>
            ${renderSyncBadge(d)}
          </div>

          <div class="badges">
            <span class="badge sector">${escapeHtml(d.setor || 'SEM SETOR')}</span>
            ${d.status === 'PESSOAL' ? `<span class="badge personal">PESSOAL</span>` : ''}
            ${d.status && d.status !== 'ATIVADO' && d.status !== 'PESSOAL' ? `<span class="badge warn">${escapeHtml(d.status)}</span>` : ''}
            ${renderCameraBadge(d.camera)}
          </div>

          <div class="card-specs">
            <div class="spec-item">
              <span class="spec-label">Modelo:</span>
              ${modelText ? escapeHtml(modelText) : '<span class="spec-missing">Falta</span>'}
            </div>
            <div class="spec-item">
              <span class="spec-label">Série:</span>
              ${d.serie ? `<span class="mono">${escapeHtml(d.serie)}</span>` : '<span class="spec-missing">Falta</span>'}
            </div>
            <div class="spec-item" style="grid-column:1 / -1;">
              <span class="spec-label">IMEI:</span>
              ${d.imei
                ? `<span class="mono">${escapeHtml(d.imei)}</span>${imeiCheck.state === 'err' ? ' <span class="spec-missing">⚠️</span>' : ''}`
                : '<span class="spec-missing">Falta</span>'}
            </div>
          </div>
        </article>`;
      })
      .join('');
  }

  // ---------- Edit / New Modal ----------
  function populateSelectAndChips(selectedSector, selectedBrand, selectedModel) {
    const sel = $('fSetor');
    const secList = state.sectors.slice();
    if (selectedSector && !secList.includes(selectedSector)) secList.push(selectedSector);
    sel.innerHTML = secList
      .map((s) => `<option value="${escapeHtml(s)}"${s === selectedSector ? ' selected' : ''}>${escapeHtml(s)}</option>`)
      .join('');

    $('brandChips').innerHTML = state.brands
      .map(
        (b) =>
          `<button type="button" class="chip${b === selectedBrand ? ' selected' : ''}" data-brand="${escapeHtml(b)}">${escapeHtml(b)}</button>`
      )
      .join('');

    $('modelChips').innerHTML = state.models
      .map(
        (m) =>
          `<button type="button" class="chip${m === (selectedModel || '').toUpperCase() ? ' selected' : ''}" data-model="${escapeHtml(m)}">${escapeHtml(m)}</button>`
      )
      .join('');
  }

  function updateCameraButtonsUI(camVal) {
    state.selectedCamera = camVal || '';
    document.querySelectorAll('#cameraButtons .cam-opt').forEach((btn) => {
      const val = btn.dataset.camera;
      btn.className = 'cam-opt';
      if (val === state.selectedCamera) {
        if (val.startsWith('Bloqueada')) btn.classList.add('active-blocked');
        else if (val.startsWith('Aberta')) btn.classList.add('active-open');
        else if (val.startsWith('Sem')) btn.classList.add('active-none');
        else btn.classList.add('active-skip');
      }
    });
  }

  function updateImeiHints() {
    const r1 = validateImei($('fImei').value);
    const h1 = $('imeiHint');
    h1.textContent = r1.text;
    h1.className = 'field-hint' + (r1.state === 'ok' ? ' ok' : r1.state === 'err' ? ' err' : '');

    const r2 = validateImei($('fImei2').value);
    const h2 = $('imei2Hint');
    h2.textContent = r2.text;
    h2.className = 'field-hint' + (r2.state === 'ok' ? ' ok' : r2.state === 'err' ? ' err' : '');
  }

  function openEditModal(deviceId) {
    const d = state.devices.find((x) => x.id === deviceId);
    if (!d) return;

    state.editingId = d.id;
    state.isNewDevice = false;

    $('editTitle').textContent = `${d.numero ? '#' + d.numero + ' — ' : ''}${d.nome || 'Sem nome'}`;
    $('editSubtitle').textContent = `${d.setor || 'Sem setor'}${d.cel ? ' · ' + d.cel : ''}${d.ramal ? ' · Ramal ' + d.ramal : ''}`;

    $('fImei').value = d.imei || '';
    $('fImei2').value = d.imei2 || '';
    $('fSerie').value = d.serie || '';
    $('fMarca').value = d.marca || '';
    $('fModelo').value = d.modelo || '';
    $('fNome').value = d.nome || '';
    $('fCel').value = d.cel || '';
    $('fStatus').value = d.status || 'ATIVADO';
    $('fObs').value = d.obsAuditoria || '';

    populateSelectAndChips(d.setor || state.sectors[0], d.marca, d.modelo);
    updateCameraButtonsUI(d.camera || '');
    updateImeiHints();

    const obsBox = $('originalObsBox');
    if (d.obsOriginal && d.obsOriginal !== '-') {
      obsBox.textContent = 'Obs. original da planilha: ' + d.obsOriginal;
      obsBox.classList.remove('hidden');
    } else {
      obsBox.classList.add('hidden');
    }

    $('btnSaveEdit').textContent = state.driveUrl ? '💾 Salvar e Enviar pro Drive' : '💾 Salvar no Celular';
    $('editModal').classList.remove('hidden');
  }

  function openNewDeviceModal(prefill) {
    state.editingId = null;
    state.isNewDevice = true;

    const defaultSector = state.filterSector !== 'TODOS' ? state.filterSector : state.sectors[0] || 'TI';
    $('editTitle').textContent = 'Novo Aparelho';
    $('editSubtitle').textContent = 'Será adicionado ao final da aba Distribuição de celulares';

    const cleanPre = String(prefill || '').trim();
    const isImeiLike = /^\d{14,16}$/.test(cleanPre);

    $('fImei').value = isImeiLike ? cleanPre : '';
    $('fImei2').value = '';
    $('fSerie').value = '';
    $('fMarca').value = '';
    $('fModelo').value = '';
    $('fNome').value = !isImeiLike ? cleanPre : '';
    $('fCel').value = '';
    $('fStatus').value = 'ATIVADO';
    $('fObs').value = '';
    $('originalObsBox').classList.add('hidden');

    populateSelectAndChips(defaultSector, '', '');
    updateCameraButtonsUI('');
    updateImeiHints();

    $('btnSaveEdit').textContent = state.driveUrl ? '💾 Cadastrar e Enviar pro Drive' : '💾 Salvar Novo Aparelho';
    $('editModal').classList.remove('hidden');
  }

  function closeEditModal() {
    $('editModal').classList.add('hidden');
  }

  async function saveEditModal() {
    const nome = $('fNome').value.trim();
    const setor = $('fSetor').value.trim().toUpperCase();
    const marca = $('fMarca').value.trim().toUpperCase();
    const modelo = $('fModelo').value.trim();
    const imei = $('fImei').value.trim();
    const imei2 = $('fImei2').value.trim();
    const serie = $('fSerie').value.trim().toUpperCase();
    const cel = $('fCel').value.trim();
    const status = $('fStatus').value;
    const obsAuditoria = $('fObs').value.trim();
    const camera = state.selectedCamera;

    if (!nome) {
      showToast('Informe o nome do responsável ou setor.', 'warn');
      $('fNome').focus();
      return;
    }

    let device;
    const ts = nowBr();

    if (state.isNewDevice) {
      device = {
        id: 'new_' + Date.now(),
        isNew: true,
        rowNum: null,
        numero: '',
        setor,
        nome,
        nomeOriginal: nome,
        nomeCompleto: '',
        cel,
        plano: '',
        ano: String(new Date().getFullYear()),
        status,
        marca,
        modelo,
        serie,
        patrimonio: '',
        imei,
        imei2,
        ramal: '',
        camera,
        obsAuditoria,
        obsOriginal: '',
        auditado: true,
        syncStatus: state.driveUrl ? 'pending' : 'idle',
        updatedAt: ts
      };
      state.devices.unshift(device);
    } else {
      device = state.devices.find((x) => x.id === state.editingId);
      if (!device) return;
      device.setor = setor;
      device.nome = nome;
      device.cel = cel;
      device.status = status;
      device.marca = marca;
      device.modelo = modelo;
      device.serie = serie;
      device.imei = imei;
      device.imei2 = imei2;
      device.camera = camera;
      device.obsAuditoria = obsAuditoria;
      device.auditado = true;
      device.updatedAt = ts;
      device.syncStatus = state.driveUrl ? 'pending' : 'idle';
    }

    saveDevices();
    closeEditModal();
    renderList();

    if (state.driveUrl) {
      showToast('Salvo! Enviando ao Google Drive...', '');
      const ok = await syncItemsToDrive([device]);
      if (ok) {
        showToast('✓ Planilha atualizada no Google Drive!', 'ok');
      } else {
        showToast('Salvo offline! Será enviado quando voltar a conexão.', 'warn');
      }
      renderList();
    } else {
      showToast('✓ Salvo localmente no celular!', 'ok');
    }
  }

  // ---------- Google Drive Sync ----------
  function buildGasUrl(baseUrl, action, token) {
    const sep = baseUrl.includes('?') ? '&' : '?';
    let url = `${baseUrl}${sep}action=${encodeURIComponent(action)}`;
    if (token) url += `&token=${encodeURIComponent(token)}`;
    return url;
  }

  async function syncItemsToDrive(items) {
    if (!state.driveUrl || !items || items.length === 0) return false;
    if (!navigator.onLine) return false;

    try {
      const payload = {
        token: state.driveToken || '',
        batch: items
      };
      const res = await fetch(state.driveUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload)
      });

      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Erro no Apps Script');

      const results = Array.isArray(data.results) ? data.results : [];
      results.forEach((r) => {
        const local = state.devices.find((d) => d.id === r.id);
        if (local) {
          local.syncStatus = 'synced';
          local.isNew = false;
          if (r.rowNum) local.rowNum = r.rowNum;
          if (r.numero) local.numero = String(r.numero);
          if (r.updatedAt) local.updatedAt = r.updatedAt;
          local.nomeOriginal = local.nome;
        }
      });

      saveDevices();
      return true;
    } catch (err) {
      console.error('Erro Drive sync:', err);
      return false;
    }
  }

  async function syncPendingQueue() {
    const pending = state.devices.filter((d) => d.syncStatus === 'pending');
    if (pending.length === 0) {
      showToast('Tudo já está sincronizado!', 'ok');
      return;
    }
    if (!state.driveUrl) {
      showToast('Configure a URL do Google Drive primeiro.', 'warn');
      openSettingsModal();
      return;
    }
    showToast(`Enviando ${pending.length} registro(s)...`, '');
    const ok = await syncItemsToDrive(pending);
    renderList();
    if (ok) {
      showToast(`✓ ${pending.length} registro(s) sincronizados com o Drive!`, 'ok');
    } else {
      showToast('Sem sinal ou chave incorreta. Mantido na fila offline.', 'err');
    }
  }

  async function testDriveConnection() {
    const url = $('fDriveUrl').value.trim();
    const token = $('fDriveToken').value.trim();
    if (!url || !url.startsWith('https://script.google.com/')) {
      $('driveStatusBox').textContent = '❌ Cole uma URL válida terminando em /exec.';
      return;
    }
    $('driveStatusBox').textContent = '⏳ Testando conexão com Google Sheets...';
    try {
      const res = await fetch(buildGasUrl(url, 'ping', token));
      const data = await res.json();
      if (data.ok) {
        $('driveStatusBox').textContent = `✅ Conectado à planilha "${data.spreadsheet}" (aba: ${data.sheet}) às ${data.time}`;
        showToast('Conexão com o Google Drive OK!', 'ok');
      } else {
        $('driveStatusBox').textContent = '❌ Erro: ' + (data.error || 'Resposta inválida');
      }
    } catch (err) {
      $('driveStatusBox').textContent =
        '❌ Não foi possível conectar. Confira se publicou o Apps Script com acesso "Qualquer pessoa". (' + err.message + ')';
    }
  }

  async function pullFromDrive(silent) {
    if (!state.driveUrl) {
      if (!silent) showToast('Salve a URL do Google Drive primeiro.', 'warn');
      return false;
    }
    const pending = state.devices.filter((d) => d.syncStatus === 'pending');
    if (pending.length > 0 && !silent) {
      const proceed = confirm(
        `Você tem ${pending.length} registro(s) na fila offline. Deseja enviar a fila primeiro antes de carregar do Drive?`
      );
      if (proceed) {
        await syncPendingQueue();
      }
    }

    showToast('Carregando aparelhos da planilha no Drive...', '');
    try {
      const res = await fetch(buildGasUrl(state.driveUrl, 'list', state.driveToken));
      const data = await res.json();
      if (!data.ok || !Array.isArray(data.devices)) {
        throw new Error(data.error || 'Formato inválido');
      }
      const pendingMap = new Map(
        state.devices.filter((d) => d.syncStatus === 'pending').map((d) => [d.id, d])
      );
      state.devices = data.devices.map((remote) => {
        if (pendingMap.has(remote.id)) return pendingMap.get(remote.id);
        return Object.assign({ nomeOriginal: remote.nome }, remote);
      });
      pendingMap.forEach((val, key) => {
        if (!state.devices.some((d) => d.id === key)) {
          state.devices.unshift(val);
        }
      });

      saveDevices();
      renderList();
      closeSettingsModal();
      showToast(`✓ ${data.devices.length} aparelhos carregados do Drive!`, 'ok');
      return true;
    } catch (err) {
      showToast('Erro ao carregar do Drive: ' + err.message, 'err');
      return false;
    }
  }

  // ---------- Barcode Scanner (Native BarcodeDetector on Moto G05 Chrome) ----------
  function classifyBarcode(rawValue) {
    const val = String(rawValue || '').trim();
    const digitsOnly = val.replace(/\D/g, '');

    // IMEI costuma ter 15 dígitos (ou 15 dígitos + sufixo /SV)
    if (/^\d{15}(\s*\/\s*\d{2})?$/.test(val) || (digitsOnly.length === 15 && isValidLuhn(digitsOnly))) {
      return { type: 'imei', value: digitsOnly.slice(0, 15) };
    }
    // 15 dígitos numéricos puros
    if (/^\d{15}$/.test(val)) {
      return { type: 'imei', value: val };
    }
    // Número de série costuma ser alfanumérico (6 a 24 caracteres)
    if (/^[A-Za-z0-9\-]{6,24}$/.test(val) && !/^\d{13}$/.test(val)) {
      return { type: 'serie', value: val.toUpperCase() };
    }
    return { type: 'other', value: val };
  }

  function renderCapturedChips() {
    const box = $('scannerCaptured');
    const chips = [];
    if (scanner.captured.imei) chips.push(`✓ IMEI 1: ${escapeHtml(scanner.captured.imei)}`);
    if (scanner.captured.imei2) chips.push(`✓ IMEI 2: ${escapeHtml(scanner.captured.imei2)}`);
    if (scanner.captured.serie) chips.push(`✓ Série: ${escapeHtml(scanner.captured.serie)}`);
    box.innerHTML = chips.map((c) => `<span class="captured-chip">${c}</span>`).join('');
  }

  async function openScanner(mode) {
    if (!window.isSecureContext) {
      showToast('A câmera exige HTTPS! Publique a pasta app no Netlify Drop ou GitHub Pages.', 'err');
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('Câmera não suportada neste navegador.', 'err');
      return;
    }

    if (!('BarcodeDetector' in window)) {
      showToast('Leitor nativo indisponível neste navegador. Use o Chrome no Android (Moto G05) ou o "Digitalizar texto" do Gboard.', 'warn');
      return;
    }

    scanner.mode = mode;
    scanner.lastCode = '';
    scanner.lastCodeAt = 0;
    scanner.torchOn = false;
    scanner.captured = { imei: '', imei2: '', serie: '' };

    const titles = {
      smart: ['Escanear *#06# (Auto)', 'Aponte para IMEI 1, IMEI 2 e Série — captura tudo automaticamente'],
      search: ['Buscar Aparelho por IMEI', 'Escaneie o código de barras *#06# para abrir ou cadastrar'],
      imei: ['Ler IMEI 1', 'Aponte para o código de barras do IMEI 1'],
      imei2: ['Ler IMEI 2', 'Aponte para o código de barras do IMEI 2'],
      serie: ['Ler N° de Série', 'Aponte para o código de barras S/N (tela ou etiqueta)']
    };
    const [t, sub] = titles[mode] || titles.smart;
    $('scannerTitle').textContent = t;
    $('scannerSubtitle').textContent = sub;
    $('btnScannerDone').classList.toggle('hidden', mode !== 'smart');
    $('scannerCaptured').innerHTML = '';
    if (mode === 'smart') renderCapturedChips();

    $('scannerOverlay').classList.remove('hidden');

    try {
      const supported = await window.BarcodeDetector.getSupportedFormats();
      const preferred = ['code_128', 'code_39', 'ean_13', 'itf', 'qr_code', 'data_matrix', 'codabar', 'code_93'];
      const formats = preferred.filter((f) => supported.includes(f));
      scanner.detector = new window.BarcodeDetector({ formats: formats.length ? formats : supported });

      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
          focusMode: 'continuous'
        },
        audio: false
      });

      scanner.stream = stream;
      scanner.track = stream.getVideoTracks()[0];
      const video = $('scannerVideo');
      video.srcObject = stream;
      await video.play();

      // Verifica suporte à lanterna (torch)
      const caps = scanner.track.getCapabilities ? scanner.track.getCapabilities() : {};
      $('btnToggleTorch').classList.toggle('hidden', !caps.torch);

      scanner.active = true;
      scanLoop();
    } catch (err) {
      closeScanner();
      showToast('Erro ao abrir câmera: ' + (err.message || 'verifique a permissão no Chrome'), 'err');
    }
  }

  async function scanLoop() {
    if (!scanner.active) return;
    const video = $('scannerVideo');
    if (video.readyState >= 2 && scanner.detector) {
      try {
        const codes = await scanner.detector.detect(video);
        if (codes && codes.length > 0) {
          for (const c of codes) {
            if (c.rawValue) {
              handleDetectedCode(c.rawValue);
              if (!scanner.active) return;
            }
          }
        }
      } catch (_) {}
    }
    scanner.rafId = requestAnimationFrame(scanLoop);
  }

  function handleDetectedCode(raw) {
    const now = Date.now();
    const val = String(raw || '').trim();
    if (!val) return;
    if (val === scanner.lastCode && now - scanner.lastCodeAt < 1400) return;
    scanner.lastCode = val;
    scanner.lastCodeAt = now;

    if (scanner.mode === 'search') {
      beepAndVibrate();
      closeScanner();
      const d15 = extractImei15(val);
      const norm = val.toUpperCase();
      const match = state.devices.find(
        (d) =>
          (d15.length === 15 && (extractImei15(d.imei) === d15 || extractImei15(d.imei2) === d15)) ||
          (d.serie && d.serie.toUpperCase() === norm)
      );
      if (match) {
        showToast(`Encontrado: ${match.nome} (${match.setor})`, 'ok');
        openEditModal(match.id);
      } else {
        showToast('IMEI não está na planilha — abrindo cadastro novo!', 'warn');
        openNewDeviceModal(d15.length === 15 ? d15 : val);
      }
      return;
    }

    if (scanner.mode === 'imei' || scanner.mode === 'imei2') {
      const d15 = extractImei15(val);
      const out = d15.length === 15 ? d15 : val;
      $(scanner.mode === 'imei' ? 'fImei' : 'fImei2').value = out;
      updateImeiHints();
      beepAndVibrate();
      closeScanner();
      showToast(`${scanner.mode.toUpperCase()} capturado: ${out}`, 'ok');
      return;
    }

    if (scanner.mode === 'serie') {
      const out = val.toUpperCase();
      $('fSerie').value = out;
      beepAndVibrate();
      closeScanner();
      showToast(`N° Série capturado: ${out}`, 'ok');
      return;
    }

    // Modo inteligente (*#06#): captura IMEI 1, IMEI 2 e Série continuamente
    const info = classifyBarcode(val);
    let updated = false;

    if (info.type === 'imei') {
      const cur1 = extractImei15(scanner.captured.imei);
      const cur2 = extractImei15(scanner.captured.imei2);
      if (!cur1) {
        scanner.captured.imei = info.value;
        updated = true;
      } else if (cur1 !== info.value && !cur2) {
        scanner.captured.imei2 = info.value;
        updated = true;
      }
    } else if (info.type === 'serie') {
      if (scanner.captured.serie !== info.value) {
        scanner.captured.serie = info.value;
        updated = true;
      }
    }

    if (updated) {
      beepAndVibrate();
      renderCapturedChips();
      $('scannerHint').textContent = 'Código capturado! Aponte para o próximo ou toque em "Usar dados capturados".';
    }
  }

  function applySmartScan() {
    if (scanner.captured.imei) $('fImei').value = scanner.captured.imei;
    if (scanner.captured.imei2) $('fImei2').value = scanner.captured.imei2;
    if (scanner.captured.serie) $('fSerie').value = scanner.captured.serie;
    updateImeiHints();
    closeScanner();
    showToast('Códigos aplicados no formulário!', 'ok');
  }

  async function toggleTorch() {
    if (!scanner.track) return;
    try {
      scanner.torchOn = !scanner.torchOn;
      await scanner.track.applyConstraints({ advanced: [{ torch: scanner.torchOn }] });
      $('btnToggleTorch').textContent = scanner.torchOn ? '🔦 Apagar' : '🔦 Luz';
    } catch (_) {
      showToast('Lanterna indisponível neste modo.', 'warn');
    }
  }

  function closeScanner() {
    scanner.active = false;
    if (scanner.rafId) cancelAnimationFrame(scanner.rafId);
    if (scanner.stream) {
      scanner.stream.getTracks().forEach((t) => t.stop());
    }
    scanner.stream = null;
    scanner.track = null;
    $('scannerVideo').srcObject = null;
    $('scannerOverlay').classList.add('hidden');
  }

  // ---------- Settings & Export ----------
  function openSettingsModal() {
    $('fDriveUrl').value = state.driveUrl || '';
    $('fDriveToken').value = state.driveToken || '';
    $('driveStatusBox').textContent = state.driveUrl
      ? 'URL configurada. Toque em "Testar" ou "Carregar dados atuais do Google Drive".'
      : 'Cole a URL (/exec) do seu Apps Script e a Chave de Acesso configurada na planilha.';
    $('settingsModal').classList.remove('hidden');
  }

  function closeSettingsModal() {
    $('settingsModal').classList.add('hidden');
  }

  async function saveDriveUrl() {
    const val = $('fDriveUrl').value.trim();
    const token = $('fDriveToken').value.trim();
    if (val && !val.startsWith('https://script.google.com/')) {
      showToast('A URL deve começar com https://script.google.com/...', 'err');
      return;
    }
    state.driveUrl = val;
    state.driveToken = token;
    localStorage.setItem(STORAGE_API_URL, val);
    localStorage.setItem(STORAGE_API_TOKEN, token);
    renderTopStatus();
    if (val) {
      await testDriveConnection();
      if (state.devices.length === 0) {
        await pullFromDrive(true);
      }
    } else {
      showToast('Conexão removida.', 'ok');
    }
  }

  function copyAutoConfigLink() {
    if (!state.driveUrl) {
      showToast('Salve a URL do Google Drive primeiro.', 'warn');
      return;
    }
    const base = window.location.origin + window.location.pathname;
    let link = `${base}?api=${encodeURIComponent(state.driveUrl)}`;
    if (state.driveToken) link += `&token=${encodeURIComponent(state.driveToken)}`;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(
        () => showToast('Link copiado! Envie para o seu WhatsApp e abra no Moto G05.', 'ok'),
        () => prompt('Copie este link:', link)
      );
    } else {
      prompt('Copie este link:', link);
    }
  }

  function exportCsv() {
    const headers = [
      'N°', 'Setor', 'Responsável', 'Linha', 'Status', 'Marca', 'Modelo',
      'IMEI', 'IMEI2', 'N° Série', 'Acesso Câmera', 'Obs Auditoria', 'Última Auditoria'
    ];
    const csvCell = (v, forceText) => {
      const s = String(v == null ? '' : v).replace(/"/g, '""');
      if (forceText && s) return `"=""${s}"""`;
      return `"${s}"`;
    };
    const lines = [headers.map((h) => csvCell(h, false)).join(';')];
    state.devices.forEach((d) => {
      lines.push([
        csvCell(d.numero, false),
        csvCell(d.setor, false),
        csvCell(d.nome, false),
        csvCell(d.cel, true),
        csvCell(d.status, false),
        csvCell(d.marca, false),
        csvCell(d.modelo, false),
        csvCell(d.imei, true),
        csvCell(d.imei2, true),
        csvCell(d.serie, true),
        csvCell(d.camera, false),
        csvCell(d.obsAuditoria, false),
        csvCell(d.updatedAt, false)
      ].join(';'));
    });

    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `auditoria_celulares_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    showToast('Arquivo CSV baixado!', 'ok');
  }

  function exportJson() {
    const blob = new Blob([JSON.stringify(state.devices, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `backup_auditoria_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    showToast('Backup JSON baixado!', 'ok');
  }

  function resetLocalData() {
    if (!confirm('Limpar o cache local do celular? Alterações ainda na fila offline serão perdidas.')) {
      return;
    }
    localStorage.removeItem(STORAGE_DEVICES);
    loadState();
    renderList();
    closeSettingsModal();
    if (state.driveUrl) {
      pullFromDrive(true);
    } else {
      showToast('Cache local limpo.', 'ok');
    }
  }

  // ---------- Event Binding ----------
  function bindEvents() {
    $('btnNewDevice').addEventListener('click', () => openNewDeviceModal(''));
    $('btnOpenSettings').addEventListener('click', openSettingsModal);
    $('btnSetupFromBanner').addEventListener('click', openSettingsModal);
    $('btnSyncQueue').addEventListener('click', syncPendingQueue);

    $('searchInput').addEventListener('input', (e) => {
      state.search = e.target.value;
      $('btnClearSearch').classList.toggle('hidden', !state.search);
      renderList();
    });
    $('btnClearSearch').addEventListener('click', () => {
      state.search = '';
      $('searchInput').value = '';
      $('btnClearSearch').classList.add('hidden');
      renderList();
    });
    $('btnScanSearch').addEventListener('click', () => openScanner('search'));

    $('statusTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-btn');
      if (!btn) return;
      state.filterStatus = btn.dataset.filter;
      document.querySelectorAll('#statusTabs .tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      renderList();
    });

    $('sectorStrip').addEventListener('click', (e) => {
      const btn = e.target.closest('.sector-pill');
      if (!btn) return;
      state.filterSector = btn.dataset.sector;
      renderList();
    });

    $('deviceList').addEventListener('click', (e) => {
      const card = e.target.closest('.card');
      if (!card) return;
      openEditModal(card.dataset.id);
    });

    // Edit modal
    $('btnCloseEdit').addEventListener('click', closeEditModal);
    $('btnCancelEdit').addEventListener('click', closeEditModal);
    $('btnSaveEdit').addEventListener('click', saveEditModal);
    $('btnSmartScan').addEventListener('click', () => openScanner('smart'));

    document.querySelectorAll('[data-scan-field]').forEach((btn) => {
      btn.addEventListener('click', () => openScanner(btn.dataset.scanField));
    });

    $('cameraButtons').addEventListener('click', (e) => {
      const btn = e.target.closest('.cam-opt');
      if (!btn) return;
      updateCameraButtonsUI(btn.dataset.camera);
    });

    $('brandChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      $('fMarca').value = chip.dataset.brand;
      document.querySelectorAll('#brandChips .chip').forEach((c) => c.classList.toggle('selected', c === chip));
    });

    $('modelChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      $('fModelo').value = chip.dataset.model;
      document.querySelectorAll('#modelChips .chip').forEach((c) => c.classList.toggle('selected', c === chip));
    });

    $('obsQuickChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      const cur = $('fObs').value.trim();
      const txt = chip.dataset.obs;
      if (!cur) $('fObs').value = txt;
      else if (!cur.includes(txt)) $('fObs').value = cur + '; ' + txt;
    });

    $('fImei').addEventListener('input', updateImeiHints);
    $('fImei2').addEventListener('input', updateImeiHints);

    // Settings modal
    $('btnCloseSettings').addEventListener('click', closeSettingsModal);
    $('btnSaveDriveUrl').addEventListener('click', saveDriveUrl);
    $('btnTestDrive').addEventListener('click', testDriveConnection);
    $('btnPullDrive').addEventListener('click', () => pullFromDrive(false));
    $('btnPushAllPending').addEventListener('click', syncPendingQueue);
    $('btnCopyAutoLink').addEventListener('click', copyAutoConfigLink);
    $('btnExportCsv').addEventListener('click', exportCsv);
    $('btnExportJson').addEventListener('click', exportJson);
    $('btnResetLocal').addEventListener('click', resetLocalData);

    // Scanner modal
    $('btnCloseScanner').addEventListener('click', closeScanner);
    $('btnScannerDone').addEventListener('click', applySmartScan);
    $('btnToggleTorch').addEventListener('click', toggleTorch);

    // Auto-sync ao reconectar Wi-Fi/4G
    window.addEventListener('online', () => {
      renderTopStatus();
      const pending = state.devices.filter((d) => d.syncStatus === 'pending');
      if (state.driveUrl && pending.length > 0) {
        syncPendingQueue();
      }
    });
    window.addEventListener('offline', renderTopStatus);
  }

  function registerSw() {
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }

  // ---------- Init ----------
  loadState();
  bindEvents();
  renderList();
  registerSw();
  if (state.autoPullPending && state.driveUrl) {
    state.autoPullPending = false;
    pullFromDrive(true);
  }
})();
