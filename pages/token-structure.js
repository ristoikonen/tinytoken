// Select the header strip and all color rectangles
const headerStrip = document.getElementById('header-strip');
const colorRects = document.querySelectorAll('.color-rect');

// Add a click event listener to each rectangle
colorRects.forEach(rect => {
  rect.addEventListener('click', () => {
    // Read the color from the clicked rectangle's data-color attribute
    const selectedColor = rect.getAttribute('data-color');

    // Apply it as the header's background color
    headerStrip.style.backgroundColor = selectedColor;
  });
});


// Sample Data Sets (Directly extracted from real project tokens)
const CODEBOOK_RGB = [[12, 10, 16], [12, 10, 64], [12, 10, 112], [12, 10, 160], [12, 10, 208], [12, 10, 250], [12, 48, 16], [12, 48, 64], [12, 48, 112], [12, 48, 160], [12, 48, 208], [12, 48, 250], [12, 88, 16], [12, 88, 64], [12, 88, 112], [12, 88, 160], [12, 88, 208], [12, 88, 250], [12, 128, 16], [12, 128, 64], [12, 128, 112], [12, 128, 160], [12, 128, 208], [12, 128, 250], [12, 168, 16], [12, 168, 64], [12, 168, 112], [12, 168, 160], [12, 168, 208], [12, 168, 250], [12, 208, 16], [12, 208, 64], [12, 208, 112], [12, 208, 160], [12, 208, 208], [12, 208, 250], [12, 248, 16], [12, 248, 64], [12, 248, 112], [12, 248, 160], [12, 248, 208], [12, 248, 250], [60, 10, 16], [60, 10, 64], [60, 10, 112], [60, 10, 160], [60, 10, 208], [60, 10, 250], [60, 48, 16], [60, 48, 64], [60, 48, 112], [60, 48, 160], [60, 48, 208], [60, 48, 250], [60, 88, 16], [60, 88, 64], [60, 88, 112], [60, 88, 160], [60, 88, 208], [60, 88, 250], [60, 128, 16], [60, 128, 64], [60, 128, 112], [60, 128, 160], [60, 128, 208], [60, 128, 250], [60, 168, 16], [60, 168, 64], [60, 168, 112], [60, 168, 160], [60, 168, 208], [60, 168, 250], [60, 208, 16], [60, 208, 64], [60, 208, 112], [60, 208, 160], [60, 208, 208], [60, 208, 250], [60, 248, 16], [60, 248, 64], [60, 248, 112], [60, 248, 160], [60, 248, 208], [60, 248, 250], [108, 10, 16], [108, 10, 64], [108, 10, 112], [108, 10, 160], [108, 10, 208], [108, 10, 250], [108, 48, 16], [108, 48, 64], [108, 48, 112], [108, 48, 160], [108, 48, 208], [108, 48, 250], [108, 88, 16], [108, 88, 64], [108, 88, 112], [108, 88, 160], [108, 88, 208], [108, 88, 250], [108, 128, 16], [108, 128, 64], [108, 128, 112], [108, 128, 160], [108, 128, 208], [108, 128, 250], [108, 168, 16], [108, 168, 64], [108, 168, 112], [108, 168, 160], [108, 168, 208], [108, 168, 250], [108, 208, 16], [108, 208, 64], [108, 208, 112], [108, 208, 160], [108, 208, 208], [108, 208, 250], [108, 248, 16], [108, 248, 64], [108, 248, 112], [108, 248, 160], [108, 248, 208], [108, 248, 250], [156, 10, 16], [156, 10, 64], [156, 10, 112], [156, 10, 160], [156, 10, 208], [156, 10, 250], [156, 48, 16], [156, 48, 64], [156, 48, 112], [156, 48, 160], [156, 48, 208], [156, 48, 250], [156, 88, 16], [156, 88, 64], [156, 88, 112], [156, 88, 160], [156, 88, 208], [156, 88, 250], [156, 128, 16], [156, 128, 64], [156, 128, 112], [156, 128, 160], [156, 128, 208], [156, 128, 250], [156, 168, 16], [156, 168, 64], [156, 168, 112], [156, 168, 160], [156, 168, 208], [156, 168, 250], [156, 208, 16], [156, 208, 64], [156, 208, 112], [156, 208, 160], [156, 208, 208], [156, 208, 250], [156, 248, 16], [156, 248, 64], [156, 248, 112], [156, 248, 160], [156, 248, 208], [156, 248, 250], [204, 10, 16], [204, 10, 64], [204, 10, 112], [204, 10, 160], [204, 10, 208], [204, 10, 250], [204, 48, 16], [204, 48, 64], [204, 48, 112], [204, 48, 160], [204, 48, 208], [204, 48, 250], [204, 88, 16], [204, 88, 64], [204, 88, 112], [204, 88, 160], [204, 88, 208], [204, 88, 250], [204, 128, 16], [204, 128, 64], [204, 128, 112], [204, 128, 160], [204, 128, 208], [204, 128, 250], [204, 168, 16], [204, 168, 64], [204, 168, 112], [204, 168, 160], [204, 168, 208], [204, 168, 250], [204, 208, 16], [204, 208, 64], [204, 208, 112], [204, 208, 160], [204, 208, 208], [204, 208, 250], [204, 248, 16], [204, 248, 64], [204, 248, 112], [204, 248, 160], [204, 248, 208], [204, 248, 250], [248, 10, 16], [248, 10, 64], [248, 10, 112], [248, 10, 160], [248, 10, 208], [248, 10, 250], [248, 48, 16], [248, 48, 64], [248, 48, 112], [248, 48, 160], [248, 48, 208], [248, 48, 250], [248, 88, 16], [248, 88, 64], [248, 88, 112], [248, 88, 160], [248, 88, 208], [248, 88, 250], [248, 128, 16], [248, 128, 64], [248, 128, 112], [248, 128, 160], [248, 128, 208], [248, 128, 250], [248, 168, 16], [248, 168, 64], [248, 168, 112], [248, 168, 160], [248, 168, 208], [248, 168, 250], [248, 208, 16], [248, 208, 64], [248, 208, 112], [248, 208, 160], [248, 208, 208], [248, 208, 250], [248, 248, 16], [248, 248, 64], [248, 248, 112], [248, 248, 160], [248, 248, 208], [248, 248, 250], [0, 0, 0], [85, 85, 85], [170, 170, 170], [255, 255, 255]];
const DATASETS = {
  image: {
    name: "Henri.jpg",
    id: "tok_00004_Henri.jpg",
    type: "IMAGE ASSET",
    totalSize: 10589,
    originalSize: 23599,
    metaLength: 1229,
    previewLength: 8656,
    dims: "520 × 200 px (Page 1)",
    flags: "0x0027 [HAS_VQ_GRID, SNARK_ATTESTED, QUICKLZ, HAS_DINO]",
    uuid: "3bbdc2ec4fa644ddac0445ec1ff2c601",
    merkle: "c5f22f2ab4735d185130605f9e01297f40317300b29ac99a31c3bff668342ba9",
    ocrSnippet: "Image Asset: Henri.jpg | Dimensions: 520x200 | DINOv3-ViT-S16-384B",
    tags: "local-image, jpg, dinov3-vit-s16, webp-preview, verified",
    previewFormat: "WEBP (0x02)",
    previewUrl: "data:image/webp;base64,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",
    metaRange: "704 .. 1932",
    previewRange: "1933 .. 10588",
    freeBytes: 15011,
    metaPct: 4.8,
    previewPct: 33.8,
    freePct: 58.65,
    vqCells: [195, 153, 147, 195, 202, 161, 161, 203, 119, 119, 113, 161, 209, 251, 251, 209, 153, 195, 195, 195, 147, 161, 161, 161, 161, 161, 161, 209, 251, 209, 209, 209, 153, 153, 195, 195, 91, 105, 167, 160, 203, 209, 251, 251, 209, 209, 209, 209, 195, 195, 195, 153, 146, 98, 209, 202, 209, 251, 209, 209, 251, 209, 203, 209, 195, 201, 195, 147, 195, 146, 202, 202, 209, 209, 251, 209, 209, 209, 209, 203, 153, 195, 195, 146, 140, 146, 202, 202, 202, 202, 251, 209, 209, 209, 209, 203, 146, 146, 153, 146, 97, 98, 202, 202, 160, 203, 251, 209, 251, 209, 203, 203, 146, 98, 98, 195, 146, 147, 202, 160, 160, 203, 251, 251, 251, 251, 209, 203, 147, 98, 55, 195, 97, 146, 202, 154, 154, 202, 209, 209, 209, 209, 209, 203, 153, 98, 98, 195, 97, 146, 202, 154, 154, 202, 209, 203, 203, 202, 203, 203, 147, 104, 104, 195, 140, 147, 153, 154, 154, 202, 202, 153, 154, 202, 154, 154, 147, 104, 104, 195, 97, 147, 153, 153, 153, 153, 153, 153, 196, 202, 195, 196, 147, 146, 153, 195, 97, 195, 202, 195, 194, 146, 153, 195, 196, 153, 153, 195, 146, 195, 154, 147, 140, 147, 196, 195, 195, 146, 146, 195, 195, 146, 146, 195, 153, 202, 154, 104, 98, 147, 154, 153, 153, 146, 147, 153, 147, 147, 104, 104, 196, 154, 153, 104, 56, 105, 154, 154, 153, 98, 147, 147, 147, 147, 146, 147]
  },
  pdf: {
    name: "Beyond Deviation and Deficit (1).pdf",
    id: "tok_00028_p1_Beyond_Deviation_and_Deficit__1_.pdf",
    type: "12-PAGE PDF DOCUMENT",
    totalSize: 14827,
    originalSize: 215590,
    metaLength: 2857,
    previewLength: 11266,
    dims: "892 × 1261 px (Page 1 of 12)",
    flags: "0x0077 [+HAS_BGE, +MULTI_PAGE_DOC, VQ, SNARK, QLZ, DINO]",
    uuid: "16420037bad84b9fb5303b44acb85794",
    merkle: "6a1a8ce531202188d4fb034e9e3727ca9c99c69f59c3ad4595bfcb551a6558c0",
    ocrSnippet: "PDF Page 1/12: Beyond Deviation and Deficit (1).pdf (210.5 KB) | Text: ISDUT...",
    tags: "local-document, pdf, page-1-of-12, pdfium-rendered, dinov3, bge-small-en-v15, verified",
    previewFormat: "WEBP (PDFium Raster)",
    previewUrl: "data:image/webp;base64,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",
    metaRange: "704 .. 3560",
    previewRange: "3561 .. 14826",
    freeBytes: 10773,
    metaPct: 11.16,
    previewPct: 44.0,
    freePct: 42.09,
    vqCells: [255, 255, 251, 251, 251, 251, 251, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 251, 251, 251, 251, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 251, 244, 251, 244, 251, 244, 244, 251, 255, 255, 255, 255, 255, 255, 255, 255, 251, 202, 202, 202, 202, 244, 202, 202, 244, 251, 251, 251, 255, 255, 255, 255, 251, 202, 244, 244, 202, 244, 202, 202, 202, 202, 251, 255, 255, 255, 255, 255, 251, 251, 251, 251, 251, 251, 251, 251, 251, 251, 251, 255, 255, 255, 255, 255, 251, 251, 251, 251, 251, 251, 251, 251, 251, 251, 255, 255, 255, 255, 255, 255, 251, 251, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 244, 202, 202, 202, 202, 202, 202, 202, 202, 202, 202, 251, 255, 255, 255, 255, 251, 244, 244, 244, 244, 244, 244, 244, 244, 244, 244, 251, 255, 255, 255, 255, 251, 202, 202, 244, 202, 244, 202, 244, 244, 202, 202, 244, 255, 255, 255, 255, 251, 202, 202, 202, 202, 202, 202, 202, 202, 244, 244, 251, 255, 255, 255, 255, 251, 244, 244, 244, 244, 244, 244, 251, 244, 251, 244, 251, 255, 255, 255, 255, 244, 202, 202, 202, 202, 202, 202, 202, 202, 202, 202, 244, 255, 255, 255, 255, 251, 251, 251, 251, 251, 251, 251, 251, 251, 251, 251, 251, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255]
  }
};

let currentAsset = "image";
let isPiled = false;

function setSampleAsset(mode) {
  currentAsset = mode;
  document.getElementById("btn-sample-image").classList.toggle("active", mode === "image");
  document.getElementById("btn-sample-pdf").classList.toggle("active", mode === "pdf");

  const d = DATASETS[mode];

  // Update Header & Hero
  document.getElementById("badge-total-size").innerText = `${d.totalSize.toLocaleString()} B / 25.6 KB`;
  document.getElementById("hero-num-meta").innerText = `${d.metaLength.toLocaleString()} B`;
  document.getElementById("hero-num-preview").innerText = `${d.previewLength.toLocaleString()} B`;

  // Update Strata Deck Cards
  document.getElementById("card-flags").innerText = d.flags;
  document.getElementById("card-dims").innerText = d.dims;
  document.getElementById("card-merkle").innerText = d.merkle.slice(0, 18) + "...";
  document.getElementById("card-meta-len").innerText = `${d.metaLength.toLocaleString()} Bytes`;
  document.getElementById("card-asset-id").innerText = d.id;
  document.getElementById("card-ocr-snippet").innerText = `"${d.ocrSnippet.slice(0, 26)}..."`;
  document.getElementById("card-tags").innerText = d.tags.slice(0, 30) + "...";
  document.getElementById("card-preview-len").innerText = `${d.previewLength.toLocaleString()} Bytes`;
  document.getElementById("card-preview-fmt").innerText = d.previewFormat;
  document.getElementById("card-free-bytes").innerText = `${d.freeBytes.toLocaleString()} B Free`;

  // Update Bento
  document.getElementById("bento-flags-val").innerText = d.flags;
  document.getElementById("bento-uuid-val").innerText = d.uuid;
  document.getElementById("bento-dims-val").innerText = d.dims;
  document.getElementById("bento-merkle-val").innerText = d.merkle;
  document.getElementById("bento-meta-snippet").innerText = JSON.stringify({
    id: d.id,
    filename: d.name,
    dimensions: d.dims,
    metaLength: d.metaLength,
    previewLength: d.previewLength,
    tags: d.tags.split(", ")
  }, null, 2);
  document.getElementById("bento-meta-offset").innerText = `OFFSET 704 · ${d.metaLength.toLocaleString()} BYTES`;

  // Update Ribbon & Tape Table
  document.getElementById("ribbon-meta").style.width = `${d.metaPct}%`;
  document.getElementById("ribbon-prev").style.width = `${d.previewPct}%`;
  document.getElementById("ribbon-free").style.width = `${d.freePct}%`;

  document.getElementById("tape-flags-val").innerText = d.flags;
  document.getElementById("tape-uuid-val").innerText = d.uuid;
  document.getElementById("tape-filesize-val").innerText = `${d.originalSize.toLocaleString()} bytes`;
  document.getElementById("tape-dims-val").innerText = d.dims;
  document.getElementById("tape-merkle-val").innerText = d.merkle.slice(0, 24) + "...";
  document.getElementById("tape-meta-range").innerText = d.metaRange;
  document.getElementById("tape-meta-size").innerText = `${d.metaLength.toLocaleString()} B`;
  document.getElementById("tape-preview-range").innerText = d.previewRange;
  document.getElementById("tape-preview-size").innerText = `${d.previewLength.toLocaleString()} B`;

  // Update Inspector Sidebar Preview Image
  const img = document.getElementById("insp-preview-img");
  img.src = d.previewUrl;
  document.getElementById("insp-uuid").innerText = d.uuid.slice(0, 16) + "...";

  // Render VQ Palette Sample
  renderVqPalette(d.vqCells);
  showToast(`Switched active sample: ${d.name}`);
}

function switchView(viewId, btn, title) {
  document.querySelectorAll(".presentation-view").forEach(el => el.classList.remove("active"));
  document.querySelectorAll(".view-deck-nav .pill-btn").forEach(el => el.classList.remove("active"));
  document.getElementById(viewId).classList.add("active");
  btn.classList.add("active");
  document.getElementById("active-view-name").innerText = title;
}



function selectCard(idx) {
  const cards = document.querySelectorAll(".strata-card");
  cards.forEach((c, i) => c.classList.toggle("selected", i === idx));

  const titleEl = document.getElementById("insp-title");
  const descEl = document.getElementById("insp-desc");
  const rangeEl = document.getElementById("insp-range");

  const d = DATASETS[currentAsset];

  switch (idx) {
    case 0:
      titleEl.innerText = "Section I: Fixed Binary Header (0..87)";
      descEl.innerText = "Contains magic GF28, uint16 version, bitmask flags, 128-bit UUID, source resolution, and page coordinates. Read in <1 µs via zero-copy DataView without decompression.";
      rangeEl.innerText = "Bytes 0 .. 87 (88 Bytes)";
      break;
    case 1:
      titleEl.innerText = "Section I: Cryptographic & Neural Lattice";
      descEl.innerText = "Houses the 32-byte Merkle root, 256-byte Ed25519 signature stub, 256-byte 16x16 VQ lattice centroids, and 64-byte GF(2^8) Reed-Solomon parity lane.";
      rangeEl.innerText = "Bytes 88 .. 703 (616 Bytes)";
      break;
    case 2:
      titleEl.innerText = "Section II: QuickLZ Compressed Metadata";
      descEl.innerText = "Variable length JSON payload holding taxonomy tags, full OCR transcript snippet, 384-dimensional DINOv3 Int8 vector, 384-dimensional BGE Int8 vector for text, and GPS geo-coordinates. Decompressed on-demand.";
      rangeEl.innerText = `Bytes ${d.metaRange} (${d.metaLength} Bytes)`;
      break;
    case 3:
      titleEl.innerText = "Section III: Visual Preview Payload";
      descEl.innerText = "320x320 lossy WebP image or SVG payload. Sliced directly in 0 µs using Section I length pointers without decompressing Section II or checking crypto signatures.";
      rangeEl.innerText = `Bytes ${d.previewRange} (${d.previewLength} Bytes)`;
      break;
  }
}

function highlightTapeRow(rowId) {
  document.querySelectorAll(".tape-detail-table tr").forEach(tr => tr.style.background = "");
  const target = document.getElementById(rowId);
  if (target) {
    target.style.background = "var(--glow-cyan-light)";
    target.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

function renderVqPalette(cells) {
  const grid = document.getElementById("insp-vq-grid");
  if (!grid) return;
  grid.innerHTML = "";
  for (let i = 0; i < 256; i++) {
    const val = cells[i] !== undefined ? cells[i] : 0;
    const rgb = CODEBOOK_RGB[val] || [128, 128, 128];
    const cell = document.createElement("div");
    cell.className = "vq-cell";
    cell.style.backgroundColor = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
    cell.title = `Cell ${i} · Centroid #${val} · rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
    grid.appendChild(cell);
  }
}

function copyTokenValue(val) {
  navigator.clipboard.writeText(val).then(() => {
    showToast(`Copied: ${val.length > 24 ? val.slice(0, 20) + "..." : val}`);
  });
}

function showToast(msg) {
  const toast = document.getElementById("chic-toast");
  toast.innerText = msg;
  toast.classList.add("visible");
  setTimeout(() => toast.classList.remove("visible"), 2200);
}

const inspPreviewImg = document.getElementById("insp-preview-img");
if (inspPreviewImg instanceof HTMLImageElement) {
  inspPreviewImg.addEventListener("error", () => {
    if (inspPreviewImg.dataset.fallbackApplied === "1") return;
    inspPreviewImg.dataset.fallbackApplied = "1";
    inspPreviewImg.src =
      "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='320' height='200' fill='%23f4f4f5'><text x='50%25' y='50%25' font-family='monospace' font-size='14' fill='%2371717a' text-anchor='middle'>Henri.jpg Preview (WebP)</text></svg>";
  });
}

// Initial render
setSampleAsset("image");

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;

  const sampleBtn = target.closest("[data-sample-asset]");
  if (sampleBtn instanceof HTMLElement && sampleBtn.dataset.sampleAsset) {
    setSampleAsset(sampleBtn.dataset.sampleAsset);
    return;
  }

  const viewBtn = target.closest("[data-switch-view]");
  if (viewBtn instanceof HTMLElement && viewBtn.dataset.switchView) {
    switchView(viewBtn.dataset.switchView, viewBtn, viewBtn.dataset.viewTitle || "");
    return;
  }

  const cardEl = target.closest("[data-select-card]");
  if (cardEl instanceof HTMLElement && cardEl.dataset.selectCard !== undefined) {
    selectCard(Number(cardEl.dataset.selectCard));
    return;
  }

  const copyBtn = target.closest("[data-copy-value]");
  if (copyBtn instanceof HTMLElement && copyBtn.dataset.copyValue !== undefined) {
    copyTokenValue(copyBtn.dataset.copyValue);
    return;
  }

  const tapeEl = target.closest("[data-tape-row]");
  if (tapeEl instanceof HTMLElement && tapeEl.dataset.tapeRow) {
    highlightTapeRow(tapeEl.dataset.tapeRow);
  }
});
