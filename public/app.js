let currentHits = [];
let selectedTokenId = null;
let currentTokenDetail = null;
let viewerMode = 'preview'; // 'preview' | 'vq' | 'full'
let zoomLevel = 1.25;
let panX = 0;
let panY = 0;
let isDragging = false;
let dragStartX = 0;
let dragStartY = 0;
let crispPixelated = false;
let activeSimilarTo = '';
let archiveCacheBust = Date.now();

function resetArchiveViewState() {
  activeSimilarTo = '';
  if (elSearch) elSearch.value = '';
  selectedTokenId = null;
  currentTokenDetail = null;
  archiveCacheBust = Date.now();
  const clearBtn = document.getElementById('btn-clear-sim');
  if (clearBtn) {
    clearBtn.classList.remove('btn-active');
    clearBtn.title = 'Clear search query or similarity filter';
  }
  const elSimRow = document.getElementById('traits-similarity-debug');
  if (elSimRow) {
    elSimRow.style.display = 'none';
    elSimRow.textContent = '';
  }
}

async function readJsonSafely(res) {
  const raw = await res.text();
  try {
    return JSON.parse(raw);
  } catch {
    return { success: false, error: `HTTP ${res.status}${raw ? `: ${raw.slice(0, 120)}` : ''}` };
  }
}

const elGrid = document.getElementById('token-grid');
const elSearch = document.getElementById('search-input');
const elViewerImg = document.getElementById('viewer-img');
const elViewerPdf = document.getElementById('viewer-pdf');
const elViewerCanvas = document.getElementById('viewer-vq-canvas');
const elCreatePanel = document.getElementById('create-archive-panel');
const elBtnCreateArchive = document.getElementById('btn-create-archive');
const elFoldersList = document.getElementById('create-folders-list');
let createFolderPaths = ['./images', './documents'];
let createFoldersInitializedFromServer = false;

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[c]);
}

const ALLOWED_LOG_TYPES = new Set(['info', 'cyan', 'success', 'error', 'warn']);
const ALLOWED_TRAIT_CATEGORIES = new Set(['Silhouette', 'Texture', 'ColorSpace', 'StructuralGrid']);

function clampByte(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(255, Math.round(num)));
}

function isSafeSameOriginAssetUrl(url, allowedPrefixes) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith('//') || /[\x00-\x1f\x7f\\]/.test(trimmed)) return false;
  return allowedPrefixes.some(prefix => trimmed.startsWith(prefix));
}

function logDebug(msg, type = 'info') {
  const elLog = document.getElementById('terminal-debug-log');
  if (!elLog) return;
  const safeType = ALLOWED_LOG_TYPES.has(type) ? type : 'info';
  const now = new Date();
  const timeStr = now.toTimeString().split(' ')[0];
  const lines = String(msg).split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    const lineEl = document.createElement('div');
    lineEl.className = `terminal-line ${safeType}`;
    const timeEl = document.createElement('span');
    timeEl.className = 'terminal-time';
    timeEl.textContent = timeStr;
    const promptEl = document.createElement('span');
    promptEl.className = 'terminal-prompt';
    promptEl.textContent = '>';
    lineEl.append(timeEl, promptEl, document.createTextNode(line));
    elLog.appendChild(lineEl);
  }
  elLog.scrollTop = elLog.scrollHeight;
}

function generateDefaultCodebook() {
  const cb = [];
  const rLevels = [12, 60, 108, 156, 204, 248];
  const gLevels = [10, 48, 88, 128, 168, 208, 248];
  const bLevels = [16, 64, 112, 160, 208, 250];
  for (const r of rLevels) {
    for (const g of gLevels) {
      for (const b of bLevels) {
        cb.push({ r, g, b });
      }
    }
  }
  cb.push({ r: 0, g: 0, b: 0 });
  cb.push({ r: 85, g: 85, b: 85 });
  cb.push({ r: 170, g: 170, b: 170 });
  cb.push({ r: 255, g: 255, b: 255 });
  return cb;
}

let codebook = generateDefaultCodebook();

function renderVqHexToCanvas(vqHex, canvas) {
  if (!canvas) return;
  if (!codebook || codebook.length === 0) codebook = generateDefaultCodebook();
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const imgData = ctx.createImageData(16, 16);
  const data = imgData.data;
  const hex = typeof vqHex === 'string' ? vqHex : '';
  for (let i = 0; i < 256; i++) {
    let idx = 0;
    if (hex.length >= (i + 1) * 2) {
      idx = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      if (Number.isNaN(idx)) idx = 0;
    }
    const c = codebook[idx] || codebook[idx % codebook.length] || { r: 120, g: 120, b: 120 };
    const p = i * 4;
    data[p] = c.r;
    data[p + 1] = c.g;
    data[p + 2] = c.b;
    data[p + 3] = 255;
  }
  ctx.putImageData(imgData, 0, 0);
}

async function loadStatsAndCodebook() {
  try {
    const statsPromise = fetch('/api/stats').then(async r => {
      if (!r.ok) {
        const errText = await r.text();
        throw new Error(`GET /api/stats failed (${r.status}): ${errText.slice(0, 100)}`);
      }
      return r.json();
    });

    const cbPromise = fetch('/api/codebook').then(async r => {
      if (!r.ok) return null;
      return r.json();
    }).catch(() => null);

    const [statsRes, cbRes] = await Promise.all([
      statsPromise.catch(err => {
        logDebug(`[ERROR] ${err.message}`, 'error');
        return null;
      }),
      cbPromise
    ]);

    if (statsRes) {
      const actualImgDir =
        statsRes.imageDirectory ||
        (statsRes.sourceDirectory && statsRes.sourceDirectory !== 'APP_IMAGE_DIR'
          ? statsRes.sourceDirectory
          : './images');
      if (!createFoldersInitializedFromServer && actualImgDir) {
        createFolderPaths = [
          actualImgDir,
          statsRes.documentDirectory || './documents',
        ];
        createFoldersInitializedFromServer = true;
        if (elCreatePanel && elCreatePanel.style.display === 'flex') {
          renderCreateFoldersList();
        }
      }
      if (statsRes.useMyGooglePhotos) {
        const btnGp = document.getElementById('btn-index-google-photos');
        if (btnGp) btnGp.style.display = 'inline-flex';
        logDebug('[ENV] USE_MY_GOOGLE_PHOTOS enabled. Ingestion button armed.', 'cyan');
      }
      logDebug(`[SYS] TinyToken active • ${statsRes.tokenCount || 0} tokens in RAM (${((statsRes.archiveSizeBytes || 0) / 1024).toFixed(1)} KB) • Source: ${statsRes.sourceDirectory || 'APP_IMAGE_DIR'}`);
    }

    if (cbRes && Array.isArray(cbRes.centroids) && cbRes.centroids.length === 256) {
      codebook = cbRes.centroids;
      renderGrid();
      if (currentTokenDetail) {
        renderVqHexToCanvas(currentTokenDetail.vqHex, elViewerCanvas);
      }
    }
  } catch (err) {
    logDebug(`[ERROR] Stats load error: ${err.message || String(err)}`, 'error');
    console.warn('loadStatsAndCodebook error:', err);
  }
}

async function runSearch({ selectFirstSimilar = false } = {}) {
  try {
    const q = elSearch.value.trim();
    const params = new URLSearchParams({ q, limit: '200' });
    if (activeSimilarTo) {
      params.set('mode', 'vq');
      params.set('similarTo', activeSimilarTo);
    }
    const res = await fetch(`/api/search?${params.toString()}`).then(async r => {
      if (!r.ok) {
        const errText = await r.text();
        throw new Error(`GET /api/search failed (${r.status}): ${errText.slice(0, 100)}`);
      }
      return r.json();
    });
    if (!res.success) {
      logDebug(`[SEARCH] Search error: ${res.error || 'Unknown error'}`, 'warning');
      return;
    }

    currentHits = res.hits || [];

    // Recover automatically if a stale similarity anchor from a previous archive yields 0 hits
    if (activeSimilarTo && currentHits.length === 0 && (res.totalIndexed || 0) > 0) {
      logDebug(`[SIMILARITY] Previous anchor '${activeSimilarTo}' not in active archive; showing all ${res.totalIndexed} tokens.`, 'info');
      resetArchiveViewState();
      return await runSearch();
    }

    renderGrid(res.totalIndexed || 0);

    if (selectFirstSimilar && currentHits.length > 0) {
      elGrid.scrollTop = 0;
      const firstSimilar = currentHits.find(h => h.id !== activeSimilarTo) || currentHits[0];
      await selectToken(firstSimilar.id);
    } else if (currentHits.length > 0 && (!selectedTokenId || !currentHits.some(h => h.id === selectedTokenId))) {
      selectToken(currentHits[0].id);
    }
  } catch (err) {
    logDebug(`[ERROR] Search error: ${err.message || String(err)}`, 'error');
    console.warn('runSearch error:', err);
  }
}

function renderGrid(totalIndexed = 0) {
  elGrid.replaceChildren();
  if (currentHits.length === 0 && totalIndexed > 0) {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'mono';
    emptyEl.style.gridColumn = '1 / -1';
    emptyEl.style.padding = '24px 12px';
    emptyEl.style.textAlign = 'center';
    emptyEl.style.color = 'var(--text-dim)';
    emptyEl.style.fontSize = '12px';
    emptyEl.textContent = `No tokens match the active filter (${totalIndexed} indexed). Click Clear to show all.`;
    elGrid.appendChild(emptyEl);
    return;
  }
  for (const hit of currentHits) {
    const card = document.createElement('div');
    card.className = 'token-card' + (hit.id === selectedTokenId ? ' selected' : '');
    card.onclick = () => selectToken(hit.id);

    const thumbWrap = document.createElement('div');
    thumbWrap.className = 'thumb-wrap';

    const canvas = document.createElement('canvas');
    canvas.className = 'thumb-canvas';
    canvas.width = 16;
    canvas.height = 16;

    const badgeTop = document.createElement('div');
    badgeTop.className = 'card-badge-top';

    const simTag = document.createElement('span');
    if (hit.similarityScore !== undefined) {
      simTag.className = 'micro-tag sim mono';
      simTag.textContent = `${Number(hit.similarityScore) || 0}% MATCH`;
    } else {
      simTag.className = 'micro-tag mono';
      simTag.textContent = String(hit.previewFormat || '');
    }
    badgeTop.appendChild(simTag);

    const pageNum = Number(hit.page) || 0;
    if (pageNum > 1) {
      const pageTag = document.createElement('span');
      pageTag.className = 'micro-tag mono';
      pageTag.textContent = `P.${pageNum}`;
      badgeTop.appendChild(pageTag);
    }

    thumbWrap.append(canvas, badgeTop);

    const titleEl = document.createElement('div');
    titleEl.className = 'card-title mono';
    const filenameStr = String(hit.filename ?? '');
    titleEl.title = filenameStr;
    titleEl.textContent = filenameStr;

    const subEl = document.createElement('div');
    subEl.className = 'card-sub mono';
    const dimSpan = document.createElement('span');
    dimSpan.textContent = `${Number(hit.width) || 0}×${Number(hit.height) || 0}`;
    const sizeSpan = document.createElement('span');
    sizeSpan.style.color = 'var(--text-medium)';
    sizeSpan.textContent = `${((Number(hit.tokenSize) || 0) / 1024).toFixed(1)}KB`;
    subEl.append(dimSpan, sizeSpan);

    card.append(thumbWrap, titleEl, subEl);
    renderVqHexToCanvas(hit.vqHex, canvas);
    elGrid.appendChild(card);
  }
}

async function selectToken(id) {
  selectedTokenId = id;
  hideLabelPopover();
  for (const [idx, hit] of currentHits.entries()) {
    const card = elGrid.children[idx];
    if (card) card.classList.toggle('selected', hit.id === id);
  }

  let res;
  try {
    res = await fetch(`/api/token/${encodeURIComponent(id)}`).then(async r => {
      if (!r.ok) {
        const errText = await r.text();
        throw new Error(`GET /api/token failed (${r.status}): ${errText.slice(0, 100)}`);
      }
      return r.json();
    });
  } catch (err) {
    logDebug(`[ERROR] Token load failed: ${err.message || String(err)}`, 'error');
    return;
  }
  if (!res.success) return;

  currentTokenDetail = res.token;
  const t = res.token;
  const tel = res.telemetry;

  // Update Viewer HUD - Display object registry intelligence: label · category
  document.getElementById('viewer-dim-badge').textContent =
    `${t.width}×${t.height} • ${t.previewFormat} • ${(t.originalFileSize / 1024).toFixed(1)} KB`;

  const objBadge = document.getElementById('viewer-slice-badge');
  const primaryLabel = t.primaryObjectLabel || (t.objectAnnotations && t.objectAnnotations.length > 0 ? `${t.objectAnnotations[0].label} · ${t.objectAnnotations[0].category}` : null);
  if (primaryLabel) {
    objBadge.textContent = primaryLabel;
    objBadge.style.color = 'var(--cyan-bright)';
    objBadge.style.borderColor = 'rgba(56, 189, 248, 0.5)';
    objBadge.title = `Object Registry: ${primaryLabel}`;
  } else {
    objBadge.textContent = 'Unassigned · Object';
    objBadge.style.color = 'var(--text-dim)';
    objBadge.style.borderColor = 'rgba(255, 255, 255, 0.12)';
    objBadge.title = 'No object registry label assigned to this token yet';
  }

  // Update 25 KB Byte-Map Bar
  const bm = t.byteMap;
  const total = bm.totalTokenBytes || 1;
  document.getElementById('bm-total').textContent =
    `${bm.totalTokenBytes.toLocaleString()} / 25,600 B (${((bm.totalTokenBytes / 25600) * 100).toFixed(1)}%)`;
  document.getElementById('bm-s1').style.width = `${Math.max(5, ((bm.section1HeaderBytes ? bm.section1HeaderBytes - 256 : 448) / total) * 100)}%`;
  document.getElementById('bm-vq').style.width = `${Math.max(5, ((256) / total) * 100)}%`;
  document.getElementById('bm-s2').style.width = `${Math.max(8, (bm.section2MetaBytes / total) * 100)}%`;
  document.getElementById('bm-s3').style.width = `${Math.max(10, (bm.section3PreviewBytes / total) * 100)}%`;

  document.getElementById('lbl-s1').textContent = `${bm.section1HeaderBytes ? bm.section1HeaderBytes - 256 : 448}B`;
  document.getElementById('lbl-s2').textContent = `${bm.section2MetaBytes}B`;
  document.getElementById('lbl-s3').textContent = `${bm.section3PreviewBytes}B`;

  // Output Live Telemetry to Terminal Debug Area & Semantic Traits Debug Row
  logDebug(`[TOKEN] Selected ${t.id} (P.${t.page}/${t.metadata?.totalPages || 1})`, 'cyan');
  const elSimRow = document.getElementById('traits-similarity-debug');
  if (activeSimilarTo) {
    const hit = currentHits.find(h => h.id === id);
    if (hit && (hit.adcDistance !== undefined || hit.similarityScore !== undefined)) {
      let simMsg = '';
      const dinoPart = (hit.dinoSimilarity !== undefined && hit.dinoSimilarity !== null) ? `DINOv3: ${hit.dinoSimilarity}%` : '';
      const bertPart = (hit.bgeSimilarity !== undefined && hit.bgeSimilarity !== null) ? `BERTv1.5: ${hit.bgeSimilarity}%` : '';
      const modelParts = [dinoPart, bertPart].filter(Boolean).join(', ');

      if (id === activeSimilarTo) {
        simMsg = modelParts ? `${modelParts} (Anchor: ${id})` : `[SIMILARITY] Anchor: ${id} • 100%`;
        logDebug(`[SIMILARITY] Anchor: ${id} • 100%${modelParts ? ` (${modelParts})` : ''}`, 'info');
      } else {
        const vsPart = `(vs ${activeSimilarTo})`;
        simMsg = modelParts ? `${modelParts} ${vsPart}` : `Score: ${hit.similarityScore}% ${vsPart}`;
        logDebug(`[SIMILARITY] ${simMsg} • ADC: ${hit.adcDistance ?? 0}`, 'success');
      }
      if (elSimRow) {
        elSimRow.textContent = simMsg;
        elSimRow.style.display = 'flex';
      }
    } else if (elSimRow) {
      elSimRow.style.display = 'none';
    }
  } else if (elSimRow) {
    elSimRow.style.display = 'none';
  }
  logDebug(`[SNARK] ${t.snarkAttestation?.valid ? `Ed25519 Verified (${t.snarkAttestation.verifiedInUs}µs • key ${(t.snarkAttestation.signerKeyIdHex || '').slice(0, 8)})` : `INVALID (${t.snarkAttestation?.failureReason || 'TAMPERED'})`}`, t.snarkAttestation?.valid ? 'info' : 'error');
  logDebug(`[RS-GF28] ${t.rsParityValid ? `Parity VALID (${t.rsCorrectedErrors} healed)` : 'Parity CORRUPTED'} | Merkle: ${(t.merkleRootHex || '').slice(0, 16)}…`, t.rsParityValid ? 'success' : 'error');
  logDebug(`[ZIP] Slice @${tel.zipDataOffset} • CRC32: ${tel.zipCrc32Hex} • Tag: ${t.homomorphicTagHex} ${t.flagLabels?.homomorphicMasked ? '(MASKED)' : '(CLEAN)'}`);

  // Date / Time in Extracted OCR & Metadata
  const createdAt = t.metadata?.createdAt;
  if (createdAt) {
    const d = new Date(createdAt);
    document.getElementById('ocr-timestamp').textContent =
      d.toLocaleString(undefined, {
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });
  } else {
    document.getElementById('ocr-timestamp').textContent = '';
  }

  // Update Semantic Visual Traits
  renderTraits(t.traits || []);

  // Extracted OCR & Object Registry Metadata (Header hex omitted)
  const objs = t.objectAnnotations || [];
  let objSection = '';
  if (objs.length > 0) {
    objSection = objs.map((obj, i) => {
      const confPct = Math.round((obj.confidence ?? 1.0) * 100);
      return `[Object Registry #${i + 1}]
Recipe ID:   ${obj.recipeId || '—'}
Label:       ${obj.label} · ${obj.category}
Model Ver:   v${obj.version ?? 1} (${obj.observationCount ?? 1} sighting${(obj.observationCount ?? 1) === 1 ? '' : 's'})
Source:      ${obj.source || 'human_verified'}
Confidence:  ${obj.confidence ?? 1.0} (${confPct}%)
Created At:  ${obj.createdAt || '—'}
Updated At:  ${obj.updatedAt || '—'}`;
    }).join('\n\n');
  } else {
    objSection = `[Object Registry]
No object recipe associated with this token yet. Click [✎ Label] to teach.`;
  }

  const tokenIdHeader = `Token ID:    ${t.id}`;
  const cleanOcr = t.metadata?.ocrText ? `[Extracted OCR & Content]\n${t.metadata.ocrText}` : '';
  document.getElementById('ocr-readout').textContent = `${tokenIdHeader}\n\n${objSection}${cleanOcr ? '\n\n' + cleanOcr : ''}`;

  // Refresh existing labels banner if label mode is currently active
  if (isLabelMode) {
    toggleLabelMode(true);
  }

  updateViewerStage();
}

function renderTraits(traits) {
  const elTraitsContainer = document.getElementById('traits-container');
  const elTraitsStatus = document.getElementById('traits-status');

  elTraitsContainer.replaceChildren();
  if (traits && traits.length > 0) {
    const verifiedCount = traits.filter(tr => tr.isManuallyVerified).length;
    elTraitsStatus.textContent = `${traits.length} DETECTED (${verifiedCount} VERIFIED)`;

    for (const tr of traits.slice(0, 6)) {
      const marker = tr.isManuallyVerified ? '🌟' : '🤖';
      const safeCategory = ALLOWED_TRAIT_CATEGORIES.has(tr.category) ? tr.category : 'ColorSpace';
      const r = clampByte(tr.rgb?.r);
      const g = clampByte(tr.rgb?.g);
      const b = clampByte(tr.rgb?.b);
      const tokenId = Number(tr.tokenId) || 0;
      const pct = Number(tr.percentage) || 0;
      const count = Number(tr.count) || 0;

      const chip = document.createElement('div');
      chip.className = `trait-chip trait-cat-${safeCategory}`;
      chip.title = `${String(tr.name ?? '')} [ID #${tokenId}] • ${pct}% of grid (${count} cells)`;

      const dot = document.createElement('span');
      dot.className = 'trait-badge-dot';
      dot.style.backgroundColor = `rgb(${r}, ${g}, ${b})`;

      const labelSpan = document.createElement('span');
      const catBold = document.createElement('b');
      catBold.textContent = `${String(tr.category ?? '')}:`;
      labelSpan.append(
        document.createTextNode(`${marker} `),
        catBold,
        document.createTextNode(` ${String(tr.name ?? '')}`),
      );

      const pctSpan = document.createElement('span');
      pctSpan.style.opacity = '0.75';
      pctSpan.style.fontWeight = '400';
      pctSpan.textContent = `(${pct}%)`;

      chip.append(dot, labelSpan, pctSpan);
      elTraitsContainer.appendChild(chip);
    }
  } else {
    elTraitsStatus.textContent = '0 DETECTED';
    const empty = document.createElement('span');
    empty.className = 'trait-empty mono';
    empty.textContent = 'No visual traits detected in this token';
    elTraitsContainer.appendChild(empty);
  }
}

function updateViewerStage() {
  if (!currentTokenDetail) return;
  renderVqHexToCanvas(currentTokenDetail.vqHex, elViewerCanvas);
  const rawSourcePath = currentTokenDetail.metadata?.sourcePath || '';
  const safeDocUrl = isSafeSameOriginAssetUrl(rawSourcePath, ['/api/document/']) ? rawSourcePath : '';
  const safeImgUrl = isSafeSameOriginAssetUrl(rawSourcePath, ['/api/image/']) ? rawSourcePath : '';
  const safePreviewUrl = isSafeSameOriginAssetUrl(currentTokenDetail.previewUrl, ['/api/token/'])
    ? `${currentTokenDetail.previewUrl}?v=${archiveCacheBust}`
    : '';
  const isDocument =
    currentTokenDetail.metadata?.mimeType === 'application/pdf' ||
    Boolean(safeDocUrl);

  if (viewerMode === 'vq') {
    elViewerImg.style.display = 'none';
    elViewerPdf.style.display = 'none';
    elViewerCanvas.style.display = 'block';
  } else if (viewerMode === 'full') {
    elViewerCanvas.style.display = 'none';
    if (isDocument && safeDocUrl) {
      elViewerImg.style.display = 'none';
      elViewerPdf.style.display = 'block';
      elViewerPdf.src = safeDocUrl;
    } else if (safeImgUrl) {
      elViewerPdf.style.display = 'none';
      elViewerImg.style.display = 'block';
      elViewerImg.src = safeImgUrl;
    } else if (safePreviewUrl) {
      elViewerPdf.style.display = 'none';
      elViewerImg.style.display = 'block';
      elViewerImg.src = safePreviewUrl;
    } else {
      elViewerImg.style.display = 'none';
      elViewerPdf.style.display = 'none';
      elViewerCanvas.style.display = 'block';
    }
  } else {
    // PREVIEW mode with failover to VQ Canvas so viewer is NEVER black
    elViewerPdf.style.display = 'none';
    const hasRaster = (currentTokenDetail.byteMap?.section3PreviewBytes || 0) > 0 && Boolean(safePreviewUrl);
    if (!hasRaster) {
      elViewerImg.style.display = 'none';
      elViewerCanvas.style.display = 'block';
    } else {
      elViewerCanvas.style.display = 'none';
      elViewerImg.style.display = 'block';
      elViewerImg.onerror = () => {
        logDebug(`[PREVIEW] Failed to load preview for ${currentTokenDetail?.id || 'token'} — showing 16×16 VQ fallback`, 'warn');
        elViewerImg.style.display = 'none';
        elViewerCanvas.style.display = 'block';
      };
      elViewerImg.src = safePreviewUrl;
    }
  }
  applyZoomTransform();
}

function applyZoomTransform() {
  const transform = `translate(${panX}px, ${panY}px) scale(${zoomLevel})`;
  elViewerImg.style.transform = transform;
  elViewerCanvas.style.transform = transform;
  elViewerImg.classList.toggle('pixelated', crispPixelated);
}

function setViewerMode(mode) {
  if (mode === 'full') return; // Source view is currently disabled
  viewerMode = mode;
  document.getElementById('mode-preview').classList.toggle('btn-active', mode === 'preview');
  document.getElementById('mode-vq').classList.toggle('btn-active', mode === 'vq');
  document.getElementById('mode-full').classList.toggle('btn-active', mode === 'full');
  updateViewerStage();
}

// Event bindings
document.getElementById('mode-preview').onclick = () => setViewerMode('preview');
document.getElementById('mode-vq').onclick = () => setViewerMode('vq');
document.getElementById('mode-full').onclick = () => setViewerMode('full');

document.getElementById('zoom-in').onclick = () => { zoomLevel = Math.min(8, zoomLevel * 1.35); applyZoomTransform(); };
document.getElementById('zoom-out').onclick = () => { zoomLevel = Math.max(0.5, zoomLevel / 1.35); applyZoomTransform(); };
document.getElementById('zoom-reset').onclick = () => { zoomLevel = 1.25; panX = 0; panY = 0; applyZoomTransform(); };
document.getElementById('toggle-pixel').onclick = (e) => {
  crispPixelated = !crispPixelated;
  e.currentTarget.classList.toggle('btn-active', crispPixelated);
  applyZoomTransform();
};

// Object Teaching & Bounding-Box Labeling Tool
let isLabelMode = false;
let isDrawingBox = false;
let drawStartX = 0;
let drawStartY = 0;
let currentSelectedBbox = [0, 0, 1, 1];
let currentSelectedCentroids = [];

const elBtnLabel = document.getElementById('btn-label-mode');
const elLabelBox = document.getElementById('label-box');
const elLabelPopover = document.getElementById('label-popover');
const elInputLabelName = document.getElementById('label-input-name');
const elSelectLabelCat = document.getElementById('label-input-cat');
const elBtnSubmitLabel = document.getElementById('btn-submit-label');
const elBtnClosePopover = document.getElementById('btn-close-popover');
const elLabelInfo = document.getElementById('label-covered-info');

function prefillLabel(name, cat) {
  if (elInputLabelName) elInputLabelName.value = name || '';
  if (elSelectLabelCat && cat) elSelectLabelCat.value = cat;
  if (elInputLabelName) elInputLabelName.focus();
}

function renderExistingLabelPills(container, headingText, objs, isCompact) {
  if (!container) return;
  container.replaceChildren();
  const title = document.createElement('span');
  title.style.color = 'var(--cyan-bright)';
  title.style.fontWeight = '600';
  title.style.display = 'inline-flex';
  title.style.alignItems = 'center';
  title.style.gap = isCompact ? '3px' : '4px';
  if (isCompact) title.style.marginBottom = '2px';
  title.textContent = headingText;
  container.appendChild(title);

  for (const a of objs) {
    container.appendChild(document.createTextNode(' '));
    const chip = document.createElement('span');
    chip.className = 'existing-label-pill';
    chip.dataset.label = String(a.label ?? '');
    chip.dataset.category = String(a.category ?? '');
    chip.textContent = `🏷️ ${a.label} · ${a.category}`;
    container.appendChild(chip);
  }
}

function toggleLabelMode(force) {
  isLabelMode = force !== undefined ? force : !isLabelMode;
  elBtnLabel.classList.toggle('btn-active', isLabelMode);
  stage.style.cursor = isLabelMode ? 'crosshair' : 'grab';

  const existingBanner = document.getElementById('stage-existing-labels');
  if (isLabelMode) {
    const objs = currentTokenDetail?.objectAnnotations || [];
    if (objs.length > 0) {
      renderExistingLabelPills(existingBanner, 'Existing Labels:', objs, false);
    } else if (existingBanner) {
      existingBanner.replaceChildren();
      const empty = document.createElement('span');
      empty.style.color = 'var(--text-low)';
      empty.textContent = 'No existing labels on this token. Drag or click on image to define bounding box.';
      existingBanner.appendChild(empty);
    }
    if (existingBanner) existingBanner.style.display = 'flex';
  } else {
    if (existingBanner) existingBanner.style.display = 'none';
    hideLabelPopover();
  }
}

function hideLabelPopover() {
  elLabelBox.style.display = 'none';
  elLabelPopover.style.display = 'none';
  isDrawingBox = false;
}

elBtnLabel.onclick = () => toggleLabelMode();
elBtnClosePopover.onclick = () => hideLabelPopover();

async function submitTaughtObject() {
  if (!selectedTokenId) return;
  const label = elInputLabelName.value.trim();
  const category = elSelectLabelCat.value;
  if (!label) {
    elInputLabelName.focus();
    return;
  }

  elBtnSubmitLabel.disabled = true;
  elBtnSubmitLabel.textContent = 'Saving...';

  try {
    const res = await fetch(`/api/token/${encodeURIComponent(selectedTokenId)}/teach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label,
        category,
        boundingBox: currentSelectedBbox,
        centroidIds: currentSelectedCentroids,
      }),
    }).then(r => r.json());

    if (res.success) {
      if (currentTokenDetail) currentTokenDetail.traits = res.traits;
      renderTraits(res.traits);
      hideLabelPopover();
      toggleLabelMode(false);
      await selectToken(selectedTokenId);
    } else {
      alert(res.error || 'Failed to teach object');
    }
  } catch (err) {
    console.error('Error teaching object:', err);
  } finally {
    elBtnSubmitLabel.disabled = false;
    elBtnSubmitLabel.textContent = '✓ Teach';
  }
}

elBtnSubmitLabel.onclick = () => submitTaughtObject();
elInputLabelName.onkeydown = (e) => {
  if (e.key === 'Enter') submitTaughtObject();
  if (e.key === 'Escape') hideLabelPopover();
};

// Mouse wheel zoom & drag pan or bounding-box draw on viewer stage
const stage = document.getElementById('viewer-stage');
for (const dragEl of [stage, elViewerImg, elViewerCanvas]) {
  dragEl?.addEventListener('dragstart', (e) => e.preventDefault());
}
stage?.addEventListener('click', (e) => {
  const pill = e.target instanceof Element ? e.target.closest('.existing-label-pill') : null;
  if (!pill || !(pill instanceof HTMLElement)) return;
  prefillLabel(pill.dataset.label || '', pill.dataset.category || '');
});
stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoomLevel = e.deltaY < 0 ? Math.min(8, zoomLevel * 1.15) : Math.max(0.5, zoomLevel / 1.15);
  applyZoomTransform();
}, { passive: false });

stage.addEventListener('mousedown', (e) => {
  if (elLabelPopover.contains(e.target)) return;

  // Always prevent native browser image drag and text selection
  e.preventDefault();

  if (isLabelMode) {
    isDrawingBox = true;
    const rect = stage.getBoundingClientRect();
    drawStartX = e.clientX - rect.left;
    drawStartY = e.clientY - rect.top;
    elLabelBox.style.left = drawStartX + 'px';
    elLabelBox.style.top = drawStartY + 'px';
    elLabelBox.style.width = '0px';
    elLabelBox.style.height = '0px';
    elLabelBox.style.display = 'block';
    elLabelPopover.style.display = 'none';
    return;
  }

  isDragging = true;
  dragStartX = e.clientX - panX;
  dragStartY = e.clientY - panY;
});

window.addEventListener('mousemove', (e) => {
  if (isLabelMode && isDrawingBox) {
    e.preventDefault();
    const rect = stage.getBoundingClientRect();
    const curX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const curY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));

    const boxLeft = Math.min(drawStartX, curX);
    const boxTop = Math.min(drawStartY, curY);
    const boxWidth = Math.abs(curX - drawStartX);
    const boxHeight = Math.abs(curY - drawStartY);

    elLabelBox.style.left = boxLeft + 'px';
    elLabelBox.style.top = boxTop + 'px';
    elLabelBox.style.width = boxWidth + 'px';
    elLabelBox.style.height = boxHeight + 'px';
    return;
  }

  if (!isDragging) return;
  panX = e.clientX - dragStartX;
  panY = e.clientY - dragStartY;
  applyZoomTransform();
});

window.addEventListener('mouseup', () => {
  if (isLabelMode && isDrawingBox) {
    isDrawingBox = false;
    const rect = stage.getBoundingClientRect();
    let boxWidth = parseFloat(elLabelBox.style.width) || 0;
    let boxHeight = parseFloat(elLabelBox.style.height) || 0;
    let boxLeft = parseFloat(elLabelBox.style.left) || 0;
    let boxTop = parseFloat(elLabelBox.style.top) || 0;

    // If user simply clicked on an object without dragging, synthesize a convenient 48x48 box on that point
    if (boxWidth < 10 || boxHeight < 10) {
      boxWidth = 48;
      boxHeight = 48;
      boxLeft = Math.max(0, Math.min(rect.width - 48, drawStartX - 24));
      boxTop = Math.max(0, Math.min(rect.height - 48, drawStartY - 24));
      elLabelBox.style.left = boxLeft + 'px';
      elLabelBox.style.top = boxTop + 'px';
      elLabelBox.style.width = boxWidth + 'px';
      elLabelBox.style.height = boxHeight + 'px';
      elLabelBox.style.display = 'block';
    }

    if (currentTokenDetail) {
      const normX = Math.max(0, Math.min(1, boxLeft / rect.width));
      const normY = Math.max(0, Math.min(1, boxTop / rect.height));
      const normW = Math.max(0.01, Math.min(1 - normX, boxWidth / rect.width));
      const normH = Math.max(0.01, Math.min(1 - normY, boxHeight / rect.height));

      currentSelectedBbox = [normX, normY, normW, normH];

      // Compute covered 16x16 centroids
      const startCellX = Math.max(0, Math.min(15, Math.floor(normX * 16)));
      const endCellX = Math.max(0, Math.min(15, Math.floor((normX + normW) * 16)));
      const startCellY = Math.max(0, Math.min(15, Math.floor(normY * 16)));
      const endCellY = Math.max(0, Math.min(15, Math.floor((normY + normH) * 16)));

      const covered = new Set();
      let cellCount = 0;
      if (currentTokenDetail.vqHex) {
        for (let cy = startCellY; cy <= endCellY; cy++) {
          for (let cx = startCellX; cx <= endCellX; cx++) {
            cellCount++;
            const idx = cy * 16 + cx;
            const cid = parseInt(currentTokenDetail.vqHex.slice(idx * 2, idx * 2 + 2), 16);
            if (!isNaN(cid)) covered.add(cid);
          }
        }
      }
      currentSelectedCentroids = Array.from(covered);

      const popLeft = Math.min(rect.width - 265, Math.max(10, boxLeft));
      const popTop = Math.min(rect.height - 145, Math.max(10, boxTop + boxHeight + 8));

      elLabelPopover.style.left = popLeft + 'px';
      elLabelPopover.style.top = popTop + 'px';
      elLabelPopover.style.display = 'block';

      elLabelInfo.textContent = `Region: ${((cellCount / 256) * 100).toFixed(1)}% of grid • ${currentSelectedCentroids.length} VQ Centroid(s)`;
      elInputLabelName.value = '';

      const popExisting = document.getElementById('popover-existing-labels');
      const objs = currentTokenDetail?.objectAnnotations || [];
      if (objs.length > 0) {
        renderExistingLabelPills(popExisting, 'Existing:', objs, true);
        popExisting.style.display = 'block';
      } else {
        popExisting.style.display = 'none';
      }

      setTimeout(() => elInputLabelName.focus(), 30);
    } else {
      hideLabelPopover();
    }
    return;
  }
  isDragging = false;
});

// Search input & VQ Similarity
elSearch.addEventListener('input', () => runSearch());

document.getElementById('btn-find-similar').onclick = async () => {
  if (!selectedTokenId) return;
  activeSimilarTo = selectedTokenId;
  const clearBtn = document.getElementById('btn-clear-sim');
  clearBtn.classList.add('btn-active');
  clearBtn.title = `Similarity filter active on ${selectedTokenId}. Click to clear.`;
  const initMsg = `[SIMILARITY] Anchor set to ${selectedTokenId}. Ranking archive by VQ ADC + DINOv3 + BERTv1.5...`;
  logDebug(initMsg, 'cyan');
  const elSimRow = document.getElementById('traits-similarity-debug');
  if (elSimRow) {
    elSimRow.textContent = initMsg;
    elSimRow.style.display = 'flex';
  }
  await runSearch({ selectFirstSimilar: true });
};

document.getElementById('btn-clear-sim').onclick = () => {
  if (activeSimilarTo) {
    logDebug(`[SIMILARITY] Cleared similarity filter (was: ${activeSimilarTo})`, 'info');
  }
  activeSimilarTo = '';
  elSearch.value = '';
  const clearBtn = document.getElementById('btn-clear-sim');
  clearBtn.classList.remove('btn-active');
  clearBtn.title = 'Clear search query or similarity filter';
  const elSimRow = document.getElementById('traits-similarity-debug');
  if (elSimRow) {
    elSimRow.style.display = 'none';
    elSimRow.textContent = '';
  }
  runSearch();
};

// Google Photos Batch Ingestion
const elBtnGooglePhotos = document.getElementById('btn-index-google-photos');
if (elBtnGooglePhotos) {
  elBtnGooglePhotos.onclick = async () => {
    elBtnGooglePhotos.disabled = true;
    const origText = elBtnGooglePhotos.textContent;
    elBtnGooglePhotos.textContent = '⏳ Indexing...';
    logDebug('[PHOTOS] Initiating Google Photos fetch (batch: 50)...', 'cyan');

    try {
      const res = await fetch('/api/photos/index-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }).then(r => r.json());

      logDebug(JSON.stringify(res), 'cyan');

      if (res.success) {
        if (Array.isArray(res.messages)) {
          for (const msg of res.messages) {
            logDebug(msg, 'success');
          }
        }
        await loadStatsAndCodebook();
        await runSearch();
      } else {
        logDebug(`[ERROR] ${res.error || 'Failed to fetch Google Photos'}`, 'error');
        if (res.authUrl) {
          logDebug(`[AUTH] Authorize read access at: ${res.authUrl}`, 'cyan');
        }
        if (Array.isArray(res.messages)) {
          for (const m of res.messages) logDebug(m, 'warning');
        }
      }
    } catch (err) {
      logDebug(`[ERROR] Network failure: ${err.message || String(err)}`, 'error');
    } finally {
      elBtnGooglePhotos.disabled = false;
      elBtnGooglePhotos.textContent = origText;
    }
  };
}

// Terminal Debug Clear
document.getElementById('btn-clear-debug')?.addEventListener('click', () => {
  const elLog = document.getElementById('terminal-debug-log');
  if (elLog) {
    elLog.replaceChildren();
    logDebug('Debug console cleared.', 'cyan');
  }
});

// Live Index Rebuild button (re-scans and rebuilds archive)
async function triggerRebuild() {
  const btn = document.getElementById('btn-rebuild');
  const prevText = btn.textContent;
  btn.textContent = '⏳ Indexing...';
  btn.disabled = true;
  try {
    logDebug(`[INDEX] Rebuilding tokens from ${createFolderPaths[0] || './images'}...`, 'cyan');
    const res = await fetch('/api/index/rebuild', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const rebuildRes = await readJsonSafely(res);
    if (res.ok && rebuildRes?.success) {
      logDebug(`[INDEX] Rebuilt ${rebuildRes.totalTokens} tokens from ${rebuildRes.imageDirectory || rebuildRes.sourceDirectory || createFolderPaths[0]} (${rebuildRes.buildElapsedMs}ms)`, 'success');
      resetArchiveViewState();
      await loadStatsAndCodebook();
      await runSearch();
    } else {
      const msg = rebuildRes?.error || `HTTP ${res.status}`;
      logDebug(`[ERROR] Rebuild failed: ${msg}`, 'error');
      alert(`Rebuild failed: ${msg}`);
    }
  } finally {
    btn.textContent = prevText;
    btn.disabled = false;
  }
}

document.getElementById('btn-rebuild').onclick = () => triggerRebuild();

// Create Archive Panel (1..N folders or Current Filtered View)
function renderCreateFoldersList() {
  if (!elFoldersList) return;
  elFoldersList.replaceChildren();
  createFolderPaths.forEach((folderVal, idx) => {
    const row = document.createElement('div');
    row.className = 'folder-row';
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'search-input mono';
    input.placeholder = idx === 0 ? 'Folder 1 (e.g. ./images)' : `Folder ${idx + 1} (e.g. ./documents)`;
    input.value = folderVal;
    input.oninput = (ev) => {
      createFoldersInitializedFromServer = true;
      createFolderPaths[idx] = ev.target.value;
    };
    row.appendChild(input);

    if (createFolderPaths.length > 1) {
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn mono';
      rmBtn.style.padding = '0.28rem 0.5rem';
      rmBtn.title = 'Remove folder';
      rmBtn.textContent = '✕';
      rmBtn.onclick = () => {
        createFolderPaths.splice(idx, 1);
        renderCreateFoldersList();
      };
      row.appendChild(rmBtn);
    }
    elFoldersList.appendChild(row);
  });
}

function toggleCreatePanel(force) {
  if (!elCreatePanel) return;
  const isOpen = force !== undefined ? force : elCreatePanel.style.display !== 'flex';
  elCreatePanel.style.display = isOpen ? 'flex' : 'none';
  elBtnCreateArchive?.classList.toggle('btn-active', isOpen);
  if (isOpen) {
    renderCreateFoldersList();
    const btnFromView = document.getElementById('btn-create-from-view');
    if (btnFromView) {
      btnFromView.textContent = `From View (${currentHits.length})`;
    }
  }
}

elBtnCreateArchive?.addEventListener('click', () => toggleCreatePanel());
document.getElementById('btn-close-create-panel')?.addEventListener('click', () => toggleCreatePanel(false));
document.getElementById('btn-add-folder')?.addEventListener('click', () => {
  createFolderPaths.push('');
  renderCreateFoldersList();
});

document.getElementById('btn-submit-create-archive')?.addEventListener('click', async () => {
  const folders = createFolderPaths.map(f => f.trim()).filter(Boolean);
  if (folders.length === 0) {
    alert('Please enter at least one folder path.');
    return;
  }
  const archiveName = document.getElementById('create-archive-name')?.value.trim() || undefined;
  const btn = document.getElementById('btn-submit-create-archive');
  const prevText = btn.textContent;
  btn.textContent = '⏳ Building...';
  btn.disabled = true;
  try {
    logDebug(`[ARCHIVE] Creating archive${archiveName ? ` '${archiveName}'` : ''} from ${folders.length} folder(s): ${folders.join(', ')}...`, 'cyan');
    const res = await fetch('/api/archive/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folders, archiveName }),
    }).then(readJsonSafely);

    if (res.success) {
      logDebug(
        `[ARCHIVE] Created ${res.totalTokens} tokens (${res.imageTokens ?? 0} img, ${res.documentTokens ?? 0} doc, ${(res.archiveBytes / 1024).toFixed(1)} KB) in ${res.buildElapsedMs}ms${res.archiveName ? ` [${res.archiveName}]` : ''}`,
        'success'
      );
      toggleCreatePanel(false);
      resetArchiveViewState();
      await loadStatsAndCodebook();
      await runSearch();
    } else {
      logDebug(`[ERROR] Create archive failed: ${res.error || 'Unknown error'}`, 'error');
      alert(`Create archive failed: ${res.error || 'Unknown error'}`);
    }
  } catch (err) {
    logDebug(`[ERROR] Create archive error: ${err.message || String(err)}`, 'error');
  } finally {
    btn.textContent = prevText;
    btn.disabled = false;
  }
});

document.getElementById('btn-create-from-view')?.addEventListener('click', async () => {
  const tokenIds = currentHits.map(h => h.id);
  if (tokenIds.length === 0) {
    alert('No tokens in the current view to build an archive from.');
    return;
  }
  const archiveName = document.getElementById('create-archive-name')?.value.trim() || undefined;
  const btn = document.getElementById('btn-create-from-view');
  const prevText = btn.textContent;
  btn.textContent = '⏳ Packing...';
  btn.disabled = true;
  try {
    logDebug(`[ARCHIVE] Creating archive${archiveName ? ` '${archiveName}'` : ''} from current view (${tokenIds.length} tokens)...`, 'cyan');
    const res = await fetch('/api/archive/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tokenIds, archiveName }),
    }).then(readJsonSafely);

    if (res.success) {
      logDebug(
        `[ARCHIVE] Packed ${res.totalTokens} tokens (${(res.archiveBytes / 1024).toFixed(1)} KB) in ${res.buildElapsedMs}ms${res.archiveName ? ` [${res.archiveName}]` : ''}`,
        'success'
      );
      toggleCreatePanel(false);
      resetArchiveViewState();
      await loadStatsAndCodebook();
      await runSearch();
    } else {
      logDebug(`[ERROR] Create from view failed: ${res.error || 'Unknown error'}`, 'error');
      alert(`Create archive failed: ${res.error || 'Unknown error'}`);
    }
  } catch (err) {
    logDebug(`[ERROR] Create from view error: ${err.message || String(err)}`, 'error');
  } finally {
    btn.textContent = prevText;
    btn.disabled = false;
  }
});

// Export Archive (Save As .zip via File System Access API or direct download fallback)
document.getElementById('btn-export-archive')?.addEventListener('click', async () => {
  const btn = document.getElementById('btn-export-archive');
  const prevText = btn.textContent;
  btn.textContent = '⏳ Exporting...';
  btn.disabled = true;

  try {
    let exportUrl = '/api/archive/export';
    let suggestedName = 'tokens.zip';
    const isFiltered = Boolean(elSearch.value.trim() || activeSimilarTo);

    if (isFiltered && currentHits.length > 0) {
      const onlyFiltered = confirm(
        `A search/similarity filter is active (${currentHits.length} matching tokens).\n\nClick OK to export ONLY these ${currentHits.length} tokens, or Cancel to export the FULL archive.`
      );
      if (onlyFiltered) {
        const ids = currentHits.map(h => h.id).join(',');
        exportUrl = `/api/archive/export?ids=${encodeURIComponent(ids)}`;
        suggestedName = `tinytoken_subset_${currentHits.length}.zip`;
      }
    }

    const res = await fetch(exportUrl);
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Export failed (${res.status}): ${errText.slice(0, 100)}`);
    }

    const cd = res.headers.get('content-disposition');
    if (cd && !isFiltered) {
      const match = cd.match(/filename="?([^";]+)"?/);
      if (match && match[1]) suggestedName = match[1];
    }

    const blob = await res.blob();

    if (typeof window.showSaveFilePicker === 'function') {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName,
          types: [{
            description: 'TinyToken ZIP Archive',
            accept: { 'application/zip': ['.zip'] },
          }],
        });
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        logDebug(`[ARCHIVE] Saved archive (${(blob.size / 1024).toFixed(1)} KB) via Save As dialog.`, 'success');
        return;
      } catch (pickerErr) {
        if (pickerErr && pickerErr.name === 'AbortError') {
          logDebug('[ARCHIVE] Export cancelled by user.', 'info');
          return;
        }
      }
    }

    // Standard browser download fallback
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = suggestedName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    logDebug(`[ARCHIVE] Downloaded ${suggestedName} (${(blob.size / 1024).toFixed(1)} KB).`, 'success');
  } catch (err) {
    logDebug(`[ERROR] Export archive error: ${err.message || String(err)}`, 'error');
    alert(`Export failed: ${err.message || String(err)}`);
  } finally {
    btn.textContent = prevText;
    btn.disabled = false;
  }
});

document.getElementById('archive-file-input')?.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (!confirm(`Transactionally swap active archive with '${file.name}'?\nAll learned visual traits and object recipes will remain persistent.`)) {
    e.target.value = '';
    return;
  }

  const btn = document.getElementById('btn-upload-archive');
  const origText = btn.textContent;
  btn.textContent = '⏳ Validating & Swapping...';

  try {
    const res = await fetch('/api/archive/swap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/zip' },
      body: file,
    });
    const data = await readJsonSafely(res);
    if (res.ok && data.success) {
      alert(`✓ Ingested Archive Generation ${data.generation} (${data.totalTokens} tokens).\nAll ${data.activeRecipesCount || 0} object recipes and visual traits preserved!`);
      resetArchiveViewState();
      await loadStatsAndCodebook();
      await runSearch();
    } else {
      alert(`Archive swap failed: ${data.error || 'Unknown error'}`);
    }
  } catch (err) {
    alert(`Upload error: ${err.message || String(err)}`);
  } finally {
    btn.textContent = origText;
    e.target.value = '';
  }
});

// Archive active tokens (Freeze snapshot into approved archive repository)
document.getElementById('btn-archive-mgmt')?.addEventListener('click', async () => {
  const btn = document.getElementById('btn-archive-mgmt');
  const label = prompt(
    'Archive Active Tokens\n\nFreeze current tokens into approved archive repository (APP_ARCHIVE_DIR).\nEnter an optional label or description for this collection:\n(e.g. "images from summer 2025 holiday")',
    ''
  );
  if (label === null) return; // User cancelled

  const prevText = btn.textContent;
  btn.textContent = '⏳ Freezing...';
  btn.disabled = true;

  try {
    logDebug(`[ARCHIVE] Freezing active archive${label.trim() ? ` with label "${label.trim()}"` : ''}...`, 'cyan');
    const res = await fetch('/api/archive/freeze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: label.trim() || undefined }),
    }).then(r => r.json());

    if (res.success) {
      const arc = res.archive;
      const msg = `✓ Successfully archived active tokens!\nFilename: ${arc.filename}\nID: ${arc.id}${arc.label ? `\nLabel: ${arc.label}` : ''}\nSHA-256: ${arc.sha256 ? arc.sha256.slice(0, 16) + '...' : 'computed'}`;
      logDebug(`[ARCHIVE] Frozen: ${arc.filename} (${(arc.size / 1024).toFixed(1)} KB)${arc.label ? ` - "${arc.label}"` : ''}`, 'success');
      alert(msg);
    } else {
      logDebug(`[ERROR] Archive freeze failed: ${res.error || 'Unknown error'}`, 'error');
      alert(`Archive failed: ${res.error || 'Unknown error'}`);
    }
  } catch (err) {
    logDebug(`[ERROR] Archive freeze error: ${err.message || String(err)}`, 'error');
    alert(`Archive error: ${err.message || String(err)}`);
  } finally {
    btn.textContent = prevText;
    btn.disabled = false;
  }
});

// Left/Right/Up/Down keyboard arrows
window.addEventListener('keydown', (e) => {
  if (document.activeElement === elSearch) return;
  if (['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
    const idx = currentHits.findIndex(h => h.id === selectedTokenId);
    if (idx !== -1) {
      const isNext = e.key === 'ArrowRight' || e.key === 'ArrowDown';
      const nextIdx = isNext
        ? (idx + 1) % currentHits.length
        : (idx - 1 + currentHits.length) % currentHits.length;

      const nextId = currentHits[nextIdx].id;
      selectToken(nextId);

      // Automatically scroll the selected element into view
      const targetEl = document.getElementById(nextId); // Adjust selector if needed
      if (targetEl) {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }

    }
  }
});

// Admin session lock/unlock (stateless HttpOnly; SameSite=Strict cookie)
let adminAuthenticated = false;
async function refreshAdminStatus() {
  const btn = document.getElementById('btn-admin-auth');
  if (!btn) return;
  try {
    const res = await fetch('/api/admin/status').then(r => r.json());
    if (!res?.adminRequired) {
      btn.style.display = 'none';
      return;
    }
    adminAuthenticated = Boolean(res.authenticated);
    btn.style.display = 'inline-flex';
    btn.textContent = adminAuthenticated ? '🔓 Admin' : '🔒 Admin';
    btn.classList.toggle('btn-active', adminAuthenticated);
  } catch {}
}

document.getElementById('btn-admin-auth')?.addEventListener('click', async () => {
  if (adminAuthenticated) {
    if (!confirm('Lock administrator session and clear HttpOnly cookie?')) return;
    await fetch('/api/admin/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    await refreshAdminStatus();
    logDebug('[AUTH] Administrator session locked.', 'cyan');
    return;
  }
  const token = prompt('Enter administrator token to unlock write operations:');
  if (!token || !token.trim()) return;
  const res = await fetch('/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: token.trim() }),
  });
  if (res.ok) {
    await refreshAdminStatus();
    logDebug('[AUTH] Administrator session unlocked (HttpOnly cookie set).', 'success');
  } else {
    const data = await res.json().catch(() => ({}));
    alert(`Admin unlock failed: ${data.error || res.status}`);
  }
});

(async () => {
  try {
    await refreshAdminStatus();
    await loadStatsAndCodebook();
    await runSearch();
  } catch (err) {
    logDebug(`[FATAL] Bootstrap error: ${err.message || String(err)}`, 'error');
  }
})();
