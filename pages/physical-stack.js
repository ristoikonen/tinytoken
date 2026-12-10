const STACK_DATASETS = {
  image: {
    name: "Henri.jpg",
    id: "tok_00004_Henri.jpg",
    totalSize: 10589,
    flags: "0x0027 [HAS_VQ, SNARK, QLZ, DINO]",
    uuid: "3bbdc2ec4fa644ddac0445ec1ff2c601",
    dims: "520 × 200 px (Page 1/1)",
    merkle: "c5f22f2ab4735d185130605f9e01297f40317300b29ac99a31c3bff668342ba9",
    metaSize: 1229,
    metaRange: "OFFSET 704 .. 1932",
    previewSize: 8656,
    previewRange: "OFFSET 1933 .. 10588",
    freeBytes: 15011,
    ocrChars: "198 Chars",
    ocrSnippet: "\"Image Asset: Henri.jpg | 520x200 | DINOv3...\"",
    tags: "local-image, jpg, dinov3, webp, verified",
    previewFormat: "320 × 320 px Lossy WebP Thumbnail",
    // Proportions
    pL1: Math.max(3.5, (88 / 25600) * 100),
    pL2: Math.max(4.0, (616 / 25600) * 100),
    pL3: Math.max(5.5, (1229 / 25600) * 100),
    pL4: (8656 / 25600) * 100,
    previewUrl: "/api/token/tok_00004_Henri.jpg/preview"
  },
  pdf: {
    name: "Beyond Deviation and Deficit (1).pdf",
    id: "tok_00028_p1_Beyond_Deviation_and_Deficit__1_.pdf",
    totalSize: 14827,
    flags: "0x0077 [+HAS_BGE, +MULTI_PAGE_DOC, VQ, SNARK, QLZ, DINO]",
    uuid: "16420037bad84b9fb5303b44acb85794",
    dims: "892 × 1261 px (Page 1 of 12)",
    merkle: "6a1a8ce531202188d4fb034e9e3727ca9c99c69f59c3ad4595bfcb551a6558c0",
    metaSize: 2857,
    metaRange: "OFFSET 704 .. 3560",
    previewSize: 11266,
    previewRange: "OFFSET 3561 .. 14826",
    freeBytes: 10773,
    ocrChars: "1,480 Chars",
    ocrSnippet: "\"PDF Page 1/12: Beyond Deviation (210.5 KB) | Text: ISDUT...\"",
    tags: "local-document, pdf, page-1-of-12, pdfium, bge-small-en-v15, verified",
    previewFormat: "320 × 320 px PDFium Raster WebP Preview",
    pL1: Math.max(3.5, (88 / 25600) * 100),
    pL2: Math.max(4.0, (616 / 25600) * 100),
    pL3: Math.max(8.0, (2857 / 25600) * 100),
    pL4: (11266 / 25600) * 100,
    previewUrl: "/api/token/tok_00028_p1_Beyond_Deviation_and_Deficit__1_.pdf/preview"
  }
};

let activeData = STACK_DATASETS.image;
let currentSegIndex = 1;

function setAsset(mode) {
  document.getElementById("btn-asset-img").classList.toggle("active", mode === "image");
  document.getElementById("btn-asset-pdf").classList.toggle("active", mode === "pdf");

  activeData = STACK_DATASETS[mode];
  const d = activeData;

  // Update TinyToken Structure Display
  document.getElementById("bar-buffer-display").innerText = `${d.totalSize.toLocaleString()} B Data / ${d.freeBytes.toLocaleString()} B Buffer Remaining`;

  // Colored Layers Breakdown in title: 88 B is blue
  document.getElementById("bar-breakdown-readout").innerHTML = `
    <span style="color: var(--glow-blue);">88 B</span> / 
    <span style="color: var(--glow-coral);">616 B</span> / 
    <span style="color: var(--glow-amber);">${d.metaSize.toLocaleString()} B</span> / 
    <span style="color: var(--glow-emerald);">${d.previewSize.toLocaleString()} B</span>
  `;

  // Update Segments
  document.getElementById("bar-seg-1").style.width = `${d.pL1}%`;
  document.getElementById("bar-seg-2").style.width = `${d.pL2}%`;
  document.getElementById("bar-seg-3").style.width = `${d.pL3}%`;
  document.getElementById("bar-seg-4").style.width = `${d.pL4}%`;

  document.getElementById("bar-seg-3").innerText = `3. ${d.metaSize.toLocaleString()} B`;
  document.getElementById("bar-seg-4").innerText = `4. ${d.previewSize.toLocaleString()} B`;
  document.getElementById("bar-seg-buf").innerText = `Buffer (${d.freeBytes.toLocaleString()} B Free)`;

  // Layer 1
  document.getElementById("val-l1-flags").innerText = d.flags;
  document.getElementById("val-l1-uuid").innerText = d.uuid.slice(0, 16) + "...";
  document.getElementById("val-l1-dims").innerText = d.dims;
  document.getElementById("val-l1-pointers").innerText = `Meta: ${d.metaSize.toLocaleString()}B · Prev: ${d.previewSize.toLocaleString()}B`;

  // Layer 2
  document.getElementById("val-l2-merkle").innerText = d.merkle.slice(0, 18) + "...";

  // Layer 3
  document.getElementById("val-l3-range").innerText = d.metaRange;
  document.getElementById("val-l3-size").innerText = `${d.metaSize.toLocaleString()} Bytes`;
  document.getElementById("val-l3-id").innerText = d.id;
  document.getElementById("val-l3-ocr-len").innerText = d.ocrChars;
  document.getElementById("val-l3-ocr-snippet").innerText = d.ocrSnippet;
  document.getElementById("val-l3-tags").innerText = d.tags;

  // Layer 4
  document.getElementById("val-l4-range").innerText = d.previewRange;
  document.getElementById("val-l4-size").innerText = `${d.previewSize.toLocaleString()} Bytes`;
  document.getElementById("val-l4-fmt-title").innerText = d.previewFormat;
  //document.getElementById("val-l4-byte-readout").innerText = `${d.previewSize.toLocaleString()} B`;

  const img = document.getElementById("val-l4-img");
  img.src = d.previewUrl;
  img.onerror = function () {
    this.src = "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='80' height='80' fill='%2327272a'><text x='50%' y='55%' font-family='monospace' font-size='11' fill='%23a1a1aa' text-anchor='middle'>Preview</text></svg>";
  };

  onBarClick(currentSegIndex);
}

// Clickable Bar Segments: do not jump to section, put round color ball around number and text in always black
function onBarClick(segIndex) {
  currentSegIndex = segIndex;
  document.querySelectorAll(".thick-bar-seg").forEach(s => s.classList.remove("active-seg"));

  const d = activeData;
  let num = segIndex;
  let ballClass = "";
  let label = "";

  switch (segIndex) {
    case 1:
      document.getElementById("bar-seg-1").classList.add("active-seg");
      ballClass = "ball-blue";
      label = "Header 88 B";
      break;
    case 2:
      document.getElementById("bar-seg-2").classList.add("active-seg");
      ballClass = "ball-coral";
      label = "Cryptographic 616 B";
      break;
    case 3:
      document.getElementById("bar-seg-3").classList.add("active-seg");
      ballClass = "ball-amber";
      label = `Metadata ${d.metaSize.toLocaleString()} B`;
      break;
    case 4:
      document.getElementById("bar-seg-4").classList.add("active-seg");
      ballClass = "ball-emerald";
      label = `Preview ${d.previewSize.toLocaleString()} B`;
      break;
    case 5:
      document.getElementById("bar-seg-buf").classList.add("active-seg");
      ballClass = "ball-slate";
      label = `Buffer ${d.freeBytes.toLocaleString()} B Free`;
      break;
  }

  printLayerInfo(num, ballClass, label);
}

// Live Readout: Hover shows thin dkgray outline, click jumps to corresponding section
function printLayerInfo(num, ballClass, label) {
  const readout = document.getElementById("bar-info-readout");
  readout.innerHTML = `
    <button class="readout-pill" data-jump-layer="${num}" title="Jump to Layer ${num} section">
      <span class="readout-ball ${ballClass}">${num}</span>
      <span class="readout-label">${label}</span>
    </button>
    <span class="readout-hint">Click any segment number to inspect section data.</span>
  `;
}

function jumpToLayerSection(num) {
  const cardMap = {
    1: "card-layer-1",
    2: "card-layer-2",
    3: "card-layer-3",
    4: "card-layer-4"
  };
  const targetId = cardMap[num];
  if (targetId) {
    const card = document.getElementById(targetId);
    if (card) {
      card.scrollIntoView({ behavior: "smooth", block: "center" });
      document.querySelectorAll(".stack-tier-card").forEach(c => c.classList.remove("highlight-card"));
      card.classList.add("highlight-card");
      setTimeout(() => card.classList.remove("highlight-card"), 1800);
    }
  }
}

// Initialize
setAsset("image");

document.addEventListener("click", (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;

  const assetBtn = target.closest("[data-asset]");
  if (assetBtn instanceof HTMLElement && assetBtn.dataset.asset) {
    setAsset(assetBtn.dataset.asset);
    return;
  }

  const jumpBtn = target.closest("[data-jump-layer]");
  if (jumpBtn instanceof HTMLElement && jumpBtn.dataset.jumpLayer) {
    jumpToLayerSection(Number(jumpBtn.dataset.jumpLayer));
    return;
  }

  const barEl = target.closest("[data-bar-layer]");
  if (barEl instanceof HTMLElement && barEl.dataset.barLayer) {
    onBarClick(Number(barEl.dataset.barLayer));
  }
});
