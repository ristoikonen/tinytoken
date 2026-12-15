## Baby Steps: Edge-Median RGB Filtering, DINOv3 Gram-PCA & Insect Canonical Cropping Verification

Date: December 10, 2026

Project: TinyToken (ristoikonen/tinytoken)

Stack: Pure Bun, TypeScript, sharp, @huggingface/transformers, DINOv3 (ViT-S/16,

384-dim)

## 1. Edge Detection on Median-Filtered RGB Images

- 1.1 Python (OpenCV + NumPy) Reference Samples

Per-Channel Canny (Combined Mask)

```
Python
import cv2
import numpy as np
bgr = cv2.imread("input.jpg")
median_bgr = cv2.medianBlur(bgr, ksize=5)
edges = np.zeros(median_bgr.shape[:2], dtype=np.uint8)
for c in range(3):
ch_edges = cv2.Canny(median_bgr[:, :, c], threshold1=50, threshold2=150)
edges = cv2.bitwise_or(edges, ch_edges)
cv2.imwrite("median_rgb_canny.png", edges)
```

## Vector Gradient Magnitude (Sobel across R, G, B)

```
Python
import cv2
import numpy as np
rgb = cv2.cvtColor(cv2.imread("input.jpg"), cv2.COLOR_BGR2RGB)
median_rgb = cv2.medianBlur(rgb, ksize=5).astype(np.float32)
grad_sq_sum = np.zeros(median_rgb.shape[:2], dtype=np.float32)
```


```
for c in range(3):
gx = cv2.Sobel(median_rgb[:, :, c], cv2.CV_32F, 1, 0, ksize=3)
gy = cv2.Sobel(median_rgb[:, :, c], cv2.CV_32F, 0, 1, ksize=3)
grad_sq_sum += gx**2 + gy**2
grad_mag = np.sqrt(grad_sq_sum)
grad_norm = cv2.normalize(grad_mag, None, 0, 255,
cv2.NORM_MINMAX).astype(np.uint8)
_, edge_mask = cv2.threshold(grad_norm, 60, 255, cv2.THRESH_BINARY)
cv2.imwrite("rgb_vector_gradient_edges.png", edge_mask)
```

## 1.2 TypeScript + Bun + Sharp Implementation

## Setup

```
Shell
bun add sharp
bun add -d @types/bun
```

## Fast Histogram Median RGB + Per-Channel Sobel Edge Map

```ts
TypeScript
import sharp from "sharp";
function medianFilterRGB(
src: Uint8Array,
width: number,
height: number,
ksize = 3
): Uint8Array {
const dst = new Uint8Array(src.length);
const half = Math.floor(ksize / 2);
const hist = new Uint16Array(256);
for (let y = 0; y < height; y++) {
for (let x = 0; x < width; x++) {
const outIdx = (y * width + x) * 3;
for (let c = 0; c < 3; c++) {
hist.fill(0);
let count = 0;
```


```ts
for (let ky = -half; ky <= half; ky++) {
const py = Math.min(height - 1, Math.max(0, y + ky));
for (let kx = -half; kx <= half; kx++) {
const px = Math.min(width - 1, Math.max(0, x + kx));
const val = src[(py * width + px) * 3 + c]!;
hist[val]++;
count++;
}
}
const target = Math.floor(count / 2);
let acc = 0;
for (let v = 0; v < 256; v++) {
acc += hist[v]!;
if (acc > target) {
dst[outIdx + c] = v;
break;
}
}
}
}
}
return dst;
}
function sobelEdgesRGB(
rgb: Uint8Array,
width: number,
height: number,
threshold = 60
): Uint8Array {
const edges = new Uint8Array(width * height);
for (let y = 1; y < height - 1; y++) {
for (let x = 1; x < width - 1; x++) {
let gradSqSum = 0;
for (let c = 0; c < 3; c++) {
const idx = (row: number, col: number) => (row * width + col) * 3 + c;
const tl = rgb[idx(y - 1, x - 1)]!;
const tc = rgb[idx(y - 1, x)]!;
const tr = rgb[idx(y - 1, x + 1)]!;
const ml = rgb[idx(y, x - 1)]!;
const mr = rgb[idx(y, x + 1)]!;
const bl = rgb[idx(y + 1, x - 1)]!;
const bc = rgb[idx(y + 1, x)]!;
const br = rgb[idx(y + 1, x + 1)]!;
```


```
const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
gradSqSum += gx * gx + gy * gy;
}
const mag = Math.sqrt(gradSqSum / 3);
edges[y * width + x] = mag >= threshold ? 255 : 0;
}
}
return edges;
}
const { data, info } = await sharp("input.jpg")
.removeAlpha()
.raw()
.toBuffer({ resolveWithObject: true });
const medianRgb = medianFilterRGB(new Uint8Array(data), info.width, info.height,
5);
const edgeMask = sobelEdgesRGB(medianRgb, info.width, info.height, 75);
await sharp(edgeMask, {
raw: { width: info.width, height: info.height, channels: 1 },
})
.png()
.toFile("median_rgb_edges.png");
```

## Sharp Built-in Shortcut

```
TypeScript
import sharp from "sharp";
await sharp("input.jpg")
.median(5)
.grayscale()
.convolve({
width: 3,
height: 3,
kernel: [-1, -1, -1, -1, 8, -1, -1, -1, -1],
})
.threshold(40)
.png()
.toFile("sharp_builtin_edges.png");
```


## 2. DINOv3 Patch Gram-Matrix PCA Evaluation

- \- Complexity: Low (< 1 ms in pure TypeScript/Bun TypedArrays). Because DINOv3 uses Gram anchoring during pre-training, patch-level spatial similarity maps stay crisp without an external YOLO detector.

- \- Steps:

- 1. Strip [CLS] + 4 register tokens to isolate patch vectors ( 𝑁 14𝑖𝑚𝑒𝑠14 = 196 for 224x224 with patch_size=16).

- 2. L2-normalize each patch vector and subtract the global patch mean.

- 3. Compute the symmetric Gram matrix \$G = X X^T \in \mathbb{R}^{N imes N}\$.

- 4. Run 30 iterations of Power Iteration to find the top eigenvector 𝑣 .1

- 5. Flip sign if border patch average is positive (assuming border patches represent background) and min-max normalize to [0, 1].

- \- Edge Cases:

- \- Small insects (< 10% frame area) may require a 336x336 input (gridH = 21, gridW = 21).

- \- Bilateral symmetry check in evaluatePatchBilateralSymmetry should ideally be evaluated after rotating the patch grid to the canonical vertical frame for diagonally posed insects.

## 3. End-to-End Verification Smoke Test

(testCanonicalCrop.ts)

## Setup

Shell

```
bun add sharp @huggingface/transformers
```

## Verification Script

Place 3–5 insect images into ./samples/ and run bun run testCanonicalCrop.ts. It

generates _1_mask.png and _2_canonical.png in ./debug_out/.

```
TypeScript
import { readdir, mkdir } from "node:fs/promises";
import { join, parse } from "node:path";
```


```
import sharp from "sharp";
import { AutoModel, AutoProcessor, RawImage } from "@huggingface/transformers";
import {
stripDinoV3SpecialTokens,
buildCanonicalInsectCrop,
type RawRgbaImage,
} from "./insectCanonicalCrop";
const SAMPLES_DIR = "./samples";
const OUT_DIR = "./debug_out";
const MODEL_ID = "onnx-community/dinov3-vits16-pretrain-lvd1689m-ONNX";
async function saveMaskDebugPng(
mask: Float32Array,
gridH: number,
gridW: number,
outPath: string
) {
const gray = new Uint8Array(gridH * gridW);
for (let i = 0; i < mask.length; i++) {
gray[i] = Math.max(0, Math.min(255, Math.round(mask[i]! * 255)));
}
await sharp(gray, { raw: { width: gridW, height: gridH, channels: 1 } })
.resize(224, 224, { kernel: "nearest" })
.png()
.toFile(outPath);
}
async function runVerification() {
await mkdir(OUT_DIR, { recursive: true });
console.log(`Loading ${MODEL_ID}...`);
const processor = await AutoProcessor.from_pretrained(MODEL_ID);
const model = await AutoModel.from_pretrained(MODEL_ID, { dtype: "fp32" });
const files = (await readdir(SAMPLES_DIR)).filter((f) =>
/\.(jpg|jpeg|png|webp)$/i.test(f)
);
if (files.length === 0) {
console.error(`No images found in ${SAMPLES_DIR}. Add 3-5 insect photos
first.`);
process.exit(1);
}
for (const file of files) {
const filePath = join(SAMPLES_DIR, file);
```


```
const baseName = parse(file).name;
const t0 = performance.now();
const { data, info } = await sharp(filePath)
.ensureAlpha()
.raw()
.toBuffer({ resolveWithObject: true });
const rawImg: RawRgbaImage = {
data: new Uint8Array(data),
width: info.width,
height: info.height,
};
const hfImage = await RawImage.read(filePath);
const inputs = await processor(hfImage);
const outputs = await model(inputs);
const hidden = outputs.last_hidden_state.data as Float32Array;
const patchGrid = stripDinoV3SpecialTokens(hidden, 14, 14, 384, 4);
const result = buildCanonicalInsectCrop(rawImg, patchGrid, {
outputSize: 224,
paddingRatio: 0.12,
maskThreshold: 0.45,
symmetryThreshold: 0.72,
fillBackground: true,
});
const elapsedMs = (performance.now() - t0).toFixed(1);
await saveMaskDebugPng(
result.foregroundMask,
14,
14,
join(OUT_DIR, `${baseName}_1_mask.png`)
);
await sharp(result.image.data, {
raw: { width: 224, height: 224, channels: 4 },
})
.png()
.toFile(join(OUT_DIR, `${baseName}_2_canonical.png`));
const angleDeg = ((result.angleRad * 180) / Math.PI).toFixed(1);
console.log(
[
`✔ ${file} (${elapsedMs} ms)`,
```


```
` Rotation: \${angleDeg}°`,
` Aspect Ratio: ${result.aspectRatio.toFixed(2)}`,
` Symmetry: ${result.symmetryScore.toFixed(3)} (mirrored:
${result.mirroredFrom})`,
].join("\n")
);
}
}
runVerification();
```

## Verification Checklist

- 2. Gram-PCA Isolation (_1_mask.png): Bright white mask over the insect body/wings and dark over bark or leaves.

- 3. Vertical Alignment (_2_canonical.png): Diagonally posed insects stand vertically along the center axis.

- 4. Edge-Median Fill: Background outside the insect mask is replaced with a smooth median color sampled from the outer edge of the photo.

- 5. Symmetry Repair: Intact insects report symmetry > 0.75 (mirrored: none); occluded or damaged specimens trigger bilateral mirroring from the intact side.
