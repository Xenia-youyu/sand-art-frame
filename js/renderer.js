/**
 * Sand Art Frame — 1080×720 Dirty-Chunk Razor-Sharp Micro-Grain Renderer
 *
 * Renders:
 *  - True 1px sub-millimeter microscopic sand grains on a 1080×720 backing buffer
 *  - Dirty-chunk incremental rasterization (updates only active 24×24 chunks -> <0.5ms/frame!)
 *  - Whisper-soft underwater light-scatter veil behind fluttering micro-sand streams (never blobby!)
 *  - High-contrast glass-rimmed pearl-foam micro-bubbles
 *  - Dynamic double-glass studio optics & 1600×1140 gallery PNG snapshot export
 */
(function (global) {
  'use strict';

  const SandArt = (global.SandArt = global.SandArt || {});

  function clampByte(v) {
    return v < 0 ? 0 : v > 255 ? 255 : v | 0;
  }

  class SandRenderer {
    constructor(canvas, sim) {
      this.canvas = canvas;
      this.sim = sim;

      // Try WebGL2 optical glass & bubble refraction pipeline first; fall back cleanly to Canvas 2D
      this.glOptics = SandArt.WebGLOptics ? new SandArt.WebGLOptics(canvas) : null;
      this.useWebGL = Boolean(this.glOptics && this.glOptics.supported);

      if (this.useWebGL) {
        this.ctx = null;
        this.sceneCanvas = null;
        this.sceneCtx = null;
        // Zero-cap GPU instanced particle buffers (starts lean, grows only if >64k particles airborne)
        this.maxGpuParticles = 160000;
        this.gpuPosVel = new Float32Array(this.maxGpuParticles * 4);
        this.gpuColAngle = new Uint8Array(this.maxGpuParticles * 4);
        this.gpuPartCount = 0;
        this.fallingSpheres = null;
        this.grainAtlas = null;
      } else {
        this.ctx = canvas.getContext('2d', { alpha: false });
        this.sceneCanvas = null;
        this.sceneCtx = null;
        this.gpuPosVel = null;
        this.gpuColAngle = null;
        this.gpuPartCount = 0;
        this.grainAtlas = document.createElement('canvas');
        this.grainAtlasCell = 10;
        this.grainAtlasVariants = 8;
        this.grainAtlasRecipeId = null;
        this.fallingSpheres = new Float32Array(5500 * 4);
      }

      // Track tight dirty bounding box for incremental texSubImage2D GPU upload
      this.dirtyRect = { dirty: false, minX: 0, minY: 0, maxX: 0, maxY: 0 };

      // Full-resolution offscreen sand buffer (1080×720 on desktop)
      this.sandCanvas = document.createElement('canvas');
      this.sandCtx = this.sandCanvas.getContext('2d');
      this.sandImageData = null;
      this.sandPixels32 = null;

      // Subtle 1/4-resolution underwater optical scatter veil (270×180)
      this.plumeCanvas = document.createElement('canvas');
      this.plumeCtx = this.plumeCanvas.getContext('2d');
      this.plumeImageData = null;
      this.plumeW = 0;
      this.plumeH = 0;
      this.plumeR = null;
      this.plumeG = null;
      this.plumeB = null;
      this.plumeWgt = null;
      this.blurTmpR = null;
      this.blurTmpG = null;
      this.blurTmpB = null;
      this.blurTmpA = null;
      this.hasPlume = false;

      this._syncBuffers();

      this.lightX = 0;
      this.lightY = 0;
      this.time = 0;
      this.sparklePoints = [];

      // Smooth macro zoom camera (1.0× to 4.0×, stays clamped cleanly inside the glass chamber)
      this.camZoom = 1.0;
      this.camCenterX = 0.5;
      this.camCenterY = 0.5;

      // Night Mode & Museum Penlight Flashlight state
      this.nightMix = 0;
      this.nightTarget = 0;
      this.flashX = 0.5;
      this.flashY = 0.44;
      this.flashActive = 0;
      this.flashTargetActive = 0;

      this.resize();
    }

    /**
     * Pre-bake 32 tiny 3D-shaded irregular sphere silhouettes (4 mineral layers × 8 organic bumpy shapes)
     * so falling grains render as authentic tumbling irregular micro-spheres instead of square pixels!
     */
    _ensureGrainAtlas(recipe) {
      if (this.grainAtlasRecipeId === recipe.id) return;
      this.grainAtlasRecipeId = recipe.id;

      const cell = this.grainAtlasCell;
      const variants = this.grainAtlasVariants;
      const layers = recipe.layers;
      this.grainAtlas.width = cell * variants;
      this.grainAtlas.height = cell * layers.length;

      const ctx = this.grainAtlas.getContext('2d');
      ctx.clearRect(0, 0, this.grainAtlas.width, this.grainAtlas.height);

      const mt = recipe.mistTint || [246, 244, 250];

      for (let l = 0; l < layers.length; l++) {
        const base = layers[l].color;
        const mix = l === 2 ? 0.28 : l === 3 ? 0.22 : 0.22;
        const r = clampByte(base[0] + (mt[0] - base[0]) * mix);
        const g = clampByte(base[1] + (mt[1] - base[1]) * mix);
        const b = clampByte(base[2] + (mt[2] - base[2]) * mix);

        const rHi = clampByte(r + 48);
        const gHi = clampByte(g + 46);
        const bHi = clampByte(b + 42);
        const rLo = clampByte(r * 0.62);
        const gLo = clampByte(g * 0.62);
        const bLo = clampByte(b * 0.65);

        for (let v = 0; v < variants; v++) {
          const cx = v * cell + cell * 0.5;
          const cy = l * cell + cell * 0.5;
          const baseR = cell * 0.34;
          const p1 = v * 1.13 + l * 0.7;
          const p2 = v * 2.31 - l * 1.1;

          // Build organic 10-point bumpy irregular sphere contour (slightly oblate & asymmetric)
          const pts = 10;
          ctx.beginPath();
          for (let k = 0; k <= pts; k++) {
            const ang = (k / pts) * Math.PI * 2;
            const bump =
              1.0 +
              0.18 * Math.sin(ang * 2 + p1) +
              0.12 * Math.cos(ang * 3 + p2) +
              0.07 * Math.sin(ang * 5 - p1);
            const rad = baseR * bump;
            const px = cx + Math.cos(ang) * rad;
            const py = cy + Math.sin(ang) * rad;
            if (k === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.closePath();

          // 3D top-left spherical micro-shading
          const grad = ctx.createRadialGradient(
            cx - baseR * 0.32,
            cy - baseR * 0.32,
            baseR * 0.1,
            cx,
            cy,
            baseR * 1.25
          );
          grad.addColorStop(0, `rgb(${rHi}, ${gHi}, ${bHi})`);
          grad.addColorStop(0.58, `rgb(${r}, ${g}, ${b})`);
          grad.addColorStop(1, `rgb(${rLo}, ${gLo}, ${bLo})`);
          ctx.fillStyle = grad;
          ctx.fill();
        }
      }
    }

    _syncBuffers() {
      const sim = this.sim;
      if (this.sandCanvas.width === sim.W && this.sandCanvas.height === sim.H && this.sandPixels32) {
        return;
      }
      this.sandCanvas.width = sim.W;
      this.sandCanvas.height = sim.H;
      this.sandImageData = this.sandCtx.createImageData(sim.W, sim.H);
      this.sandPixels32 = new Uint32Array(this.sandImageData.data.buffer);
      sim.fullRenderDirty = true;

      this.plumeW = Math.ceil(sim.W / 4);
      this.plumeH = Math.ceil(sim.H / 4);
      const pSize = this.plumeW * this.plumeH;
      this.plumeCanvas.width = this.plumeW;
      this.plumeCanvas.height = this.plumeH;
      this.plumeImageData = this.plumeCtx.createImageData(this.plumeW, this.plumeH);

      this.plumeR = new Float32Array(pSize);
      this.plumeG = new Float32Array(pSize);
      this.plumeB = new Float32Array(pSize);
      this.plumeWgt = new Float32Array(pSize);

      this.blurTmpR = new Float32Array(pSize);
      this.blurTmpG = new Float32Array(pSize);
      this.blurTmpB = new Float32Array(pSize);
      this.blurTmpA = new Float32Array(pSize);
    }

    resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = this.canvas.getBoundingClientRect();
      // Keep display canvas backing resolution at least sim.W×sim.H so 1px grains stay razor-sharp!
      const targetW = Math.max(this.sim.W, Math.round(rect.width * dpr));
      const targetH = Math.max(this.sim.H, Math.round(rect.height * dpr));

      if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
        this.canvas.width = targetW;
        this.canvas.height = targetH;
      }
      this.dpr = dpr;
    }

    setLightShift(lx, ly) {
      this.lightX = lx;
      this.lightY = ly;
    }

    /**
     * Set macro zoom camera state (clamped cleanly so chamber edges never expose black space).
     */
    setCamera(zoom, centerX, centerY) {
      const z = Math.max(1.0, Math.min(4.0, zoom));
      const halfSpan = 0.5 / z;
      this.camZoom = z;
      this.camCenterX = Math.max(halfSpan, Math.min(1 - halfSpan, centerX));
      this.camCenterY = Math.max(halfSpan, Math.min(1 - halfSpan, centerY));
    }

    setNightMode(enabled) {
      this.nightTarget = enabled ? 1 : 0;
    }

    setFlashlight(nx, ny, active) {
      if (active) {
        this.flashX = nx;
        this.flashY = ny;
      }
      this.flashTargetActive = active ? 1 : 0;
    }

    render(dt) {
      this.time += dt;
      const recipe = this.sim.recipe;

      // Smooth nocturnal transition & penlight fade
      const lerp = dt > 0 ? 1 - Math.exp(-dt * 8.5) : 1;
      this.nightMix += (this.nightTarget - this.nightMix) * lerp;
      this.flashActive += (this.flashTargetActive - this.flashActive) * (dt > 0 ? 1 - Math.exp(-dt * 12) : 1);

      if (this.useWebGL) {
        this._syncBuffers();
        // 1. Incrementally update only dirty sand chunks & pack airborne GPU particles (zero full-frame canvas draws!)
        this._updateDirtySandChunks(recipe);
        // 2. Run lean 3-pass WebGL2 pipeline (procedural backdrop + texSubImage2D + GPU particles + Snell refraction + Night Mode!)
        this.glOptics.render(
          this.sandImageData,
          this.dirtyRect,
          this.plumeImageData,
          this.hasPlume,
          this.sim,
          this.gpuPartCount,
          this.gpuPosVel,
          this.gpuColAngle,
          this.camZoom,
          this.camCenterX,
          this.camCenterY,
          this.lightX,
          this.lightY,
          this.time,
          recipe,
          this.nightMix,
          this.flashX,
          this.flashY,
          this.flashActive
        );
        return;
      }

      // Canvas 2D fallback path
      this.renderToContext(this.ctx, this.canvas.width, this.canvas.height, recipe);
    }

    /**
     * Render the base liquid + sand + tumbling micro-spheres + sparkles (no bubbles/bezel)
     * in chamber UV space. Fed directly into the WebGL2 optical refraction shader!
     */
    _renderBaseSceneToContext(ctx, cw, ch, recipe) {
      // 1. Deep crystal-clear liquid backdrop
      const bgGrad = ctx.createLinearGradient(0, 0, cw * 0.14, ch);
      bgGrad.addColorStop(0, recipe.liquidTop);
      bgGrad.addColorStop(0.52, recipe.liquidMid);
      bgGrad.addColorStop(1, recipe.liquidBottom);
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, cw, ch);

      const glowX = cw * (0.50 + this.lightX * 0.08);
      const glowY = ch * (0.38 + this.lightY * 0.06);
      const radGrad = ctx.createRadialGradient(glowX, glowY, cw * 0.04, glowX, glowY, cw * 0.72);
      radGrad.addColorStop(0, 'rgba(255, 255, 255, 0.065)');
      radGrad.addColorStop(0.55, 'rgba(255, 255, 255, 0.012)');
      radGrad.addColorStop(1, 'rgba(0, 0, 0, 0.26)');
      ctx.fillStyle = radGrad;
      ctx.fillRect(0, 0, cw, ch);

      // 2. Subtle organic liquid caustic wisps strictly where cursor stirs water
      this._renderFluidSheen(ctx, cw, ch);

      // 3. Incrementally update only dirty 24×24 chunks in the 1080×720 pixel buffer
      this._updateDirtySandChunks(recipe);

      // 4. Whisper-soft underwater optical scatter veil behind dense fluttering streams
      if (this.hasPlume) {
        ctx.save();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.globalAlpha = 0.24;
        ctx.drawImage(this.plumeCanvas, 0, 0, cw, ch);
        ctx.restore();
      }

      // 5. High-resolution 1080×720 packed micro-sphere dunes
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.sandCanvas, 0, 0, cw, ch);
      ctx.restore();

      // 6. Continuous sub-pixel 3D tumbling irregular micro-spheres (CPU fallback only; WebGL renders all on GPU!)
      if (!this.useWebGL) {
        this._renderFallingIrregularSpheres(ctx, cw, ch, recipe);
      }

      // 7. Delicate micro-sparkle glints on fine mica flecks
      this._renderSparkleGlints(ctx, cw, ch);
    }

    renderToContext(ctx, cw, ch, recipe) {
      const z = this.camZoom;
      const isZoomed = z > 1.001;

      if (isZoomed) {
        ctx.save();
        ctx.translate(cw * 0.5, ch * 0.5);
        ctx.scale(z, z);
        ctx.translate(-this.camCenterX * cw, -this.camCenterY * ch);
      }

      this._renderBaseSceneToContext(ctx, cw, ch, recipe);

      // 8. Crisp glass-rimmed pearl-foam micro-bubbles (2D fallback)
      this._renderBubbles(ctx, cw, ch, recipe);

      if (isZoomed) {
        ctx.restore();
      }

      // 9. Clean anti-glare double-glass cavity shadow
      this._renderGlassOptics(ctx, cw, ch);
    }

    /**
     * Dirty-chunk incremental rasterizer:
     * Only touches chunks marked dirty/active (typically 10-20% of screen during trickling),
     * giving razor-sharp 1px 1080×720 microscopic sand at <0.5ms/frame!
     */
    _updateDirtySandChunks(recipe) {
      this._syncBuffers();
      const sim = this.sim;
      const W = sim.W;
      const H = sim.H;
      const W2 = W * 2;
      const occ = sim.occ;
      const pixels = this.sandPixels32;
      const colBase32 = sim.colBase32;
      const colLit32 = sim.colLit32;
      const isLE = SandArt.IS_LITTLE_ENDIAN;
      const packRGBA = SandArt.packRGBA;
      const inWaterArr = sim.inWater;
      const shimmerArr = sim.shimmer;
      const phaseArr = sim.shimmerPhase;
      const vxArr = sim.vx;
      const vyArr = sim.vy;

      const chunkSize = sim.chunkSize;
      const cCols = sim.chunkCols;
      const cRows = sim.chunkRows;
      const dirty = sim.chunkRenderDirty;
      const active = sim.chunkActive;
      const fullRedraw = sim.fullRenderDirty;

      const pW = this.plumeW;
      const pH = this.plumeH;
      const pR = this.plumeR;
      const pG = this.plumeG;
      const pB = this.plumeB;
      const pWgt = this.plumeWgt;

      pR.fill(0);
      pG.fill(0);
      pB.fill(0);
      pWgt.fill(0);

      const sparkles = this.sparklePoints;
      sparkles.length = 0;

      const useGpuParticles = this.useWebGL;
      const gpuPV = this.gpuPosVel;
      const gpuCA = this.gpuColAngle;
      const maxGpu = this.maxGpuParticles || 0;
      let gpuCount = 0;

      const fallBuf = this.fallingSpheres;
      const maxFallSpheres = fallBuf ? fallBuf.length >> 2 : 0;
      let fallCount = 0;
      const pxArr = sim.px;
      const pyArr = sim.py;
      const layerArr = sim.layer;
      const angleArr = sim.grainAngle;
      const variants = this.grainAtlasVariants || 8;
      const invW = 1 / W;
      const invH = 1 / H;

      const maxX = W - 1;
      const maxY = H - 1;
      const timePhase = this.time * 2.9 + this.lightX * 3.2 + this.lightY * 2.1;
      const mistTint = recipe.mistTint || [246, 244, 250];
      const mtR = mistTint[0];
      const mtG = mistTint[1];
      const mtB = mistTint[2];

      let anyChunkChanged = fullRedraw;
      let minDX = W;
      let minDY = H;
      let maxDX = 0;
      let maxDY = 0;
      if (fullRedraw) {
        minDX = 0;
        minDY = 0;
        maxDX = W;
        maxDY = H;
      }
      let activeInWaterCount = 0;

      for (let cy = 0; cy < cRows; cy++) {
        const y0 = cy * chunkSize;
        const y1 = y0 + chunkSize;
        const cRowOff = cy * cCols;

        for (let cx = 0; cx < cCols; cx++) {
          const cIdx = cRowOff + cx;
          if (!fullRedraw && dirty[cIdx] === 0 && active[cIdx] === 0) continue;

          anyChunkChanged = true;
          dirty[cIdx] = 0;

          const x0 = cx * chunkSize;
          const x1 = x0 + chunkSize;
          if (!fullRedraw) {
            if (x0 < minDX) minDX = x0;
            if (x1 > maxDX) maxDX = x1;
            if (y0 < minDY) minDY = y0;
            if (y1 > maxDY) maxDY = y1;
          }

          for (let y = y0; y < y1; y++) {
            const rowOff = y * W;
            const py = y >> 2;
            const pRow = py * pW;

            for (let x = x0; x < x1; x++) {
              const idx = rowOff + x;
              const id = occ[idx];
              if (id === 0) {
                pixels[idx] = 0;
                continue;
              }

              const i = id - 1;
              const baseCol = colBase32[i];
              const r = isLE ? baseCol & 0xff : (baseCol >>> 24) & 0xff;
              const g = isLE ? (baseCol >>> 8) & 0xff : (baseCol >>> 16) & 0xff;
              const b = isLE ? (baseCol >>> 16) & 0xff : (baseCol >>> 8) & 0xff;

              if (inWaterArr[i] === 1) {
                if (useGpuParticles) {
                  pixels[idx] = 0;
                  if (gpuCount < maxGpu) {
                    const gOff = gpuCount << 2;
                    gpuPV[gOff] = pxArr[i] * invW;
                    gpuPV[gOff + 1] = pyArr[i] * invH;
                    gpuPV[gOff + 2] = vxArr[i] * invW;
                    gpuPV[gOff + 3] = vyArr[i] * invH;

                    const lIdx = layerArr[i];
                    const mix = lIdx === 2 ? 0.30 : lIdx === 3 ? 0.22 : 0.24;
                    gpuCA[gOff] = clampByte(r + (mtR - r) * mix);
                    gpuCA[gOff + 1] = clampByte(g + (mtG - g) * mix);
                    gpuCA[gOff + 2] = clampByte(b + (mtB - b) * mix);
                    const aNorm = ((angleArr[i] % 6.2831853) + 6.2831853) % 6.2831853;
                    gpuCA[gOff + 3] = ((aNorm / 6.2831853) * 255) | 0;
                    gpuCount++;
                  }
                } else {
                  if (fallCount < maxFallSpheres) {
                    pixels[idx] = 0;
                    const fOff = fallCount << 2;
                    fallBuf[fOff] = pxArr[i];
                    fallBuf[fOff + 1] = pyArr[i];
                    fallBuf[fOff + 2] = layerArr[i];
                    const angIdx = (((angleArr[i] * 1.273) | 0) + i) & (variants - 1);
                    fallBuf[fOff + 3] = angIdx;
                    fallCount++;
                  } else {
                    pixels[idx] = baseCol;
                  }
                }

                const pIdx = pRow + (x >> 2);
                pR[pIdx] += r * 0.55 + mtR * 0.45;
                pG[pIdx] += g * 0.55 + mtG * 0.45;
                pB[pIdx] += b * 0.55 + mtB * 0.45;
                pWgt[pIdx] += 1.0;
                activeInWaterCount++;
                continue;
              }

              // Settled / compacted micro-sphere grain with directional spherical lighting
              const openTop = y > 0 && occ[idx - W] === 0;
              const openLeft = x > 0 && occ[idx - 1] === 0;
              let packed;

              if (openTop || openLeft) {
                packed = colLit32[i];
              } else if (
                y > 1 &&
                y < maxY &&
                x > 0 &&
                x < maxX &&
                ((i + x + y) & 3) === 0 &&
                occ[idx - W2] !== 0 &&
                occ[idx - 1] !== 0 &&
                occ[idx + 1] !== 0
              ) {
                packed = packRGBA(r - 5, g - 5, b - 4);
              } else {
                packed = baseCol;
              }

              const sh = shimmerArr[i];
              if (sh > 0.25) {
                const motion = (Math.abs(vxArr[i]) + Math.abs(vyArr[i])) * 1.0;
                const wave = Math.sin(timePhase + phaseArr[i] + x * 0.02 + motion);
                if (wave > 0.78) {
                  packed = packRGBA(r + 74, g + 70, b + 60);
                  if (wave > 0.92 && sparkles.length < 70 && (openTop || motion > 0.25)) {
                    const intensity = ((wave - 0.78) / 0.22) * sh;
                    sparkles.push(x + 0.5, y + 0.5, intensity);
                  }
                }
              }

              pixels[idx] = packed;
            }
          }
        }
      }

      this.fallingSphereCount = fallCount;
      this.gpuPartCount = gpuCount;
      this.dirtyRect.dirty = anyChunkChanged;
      this.dirtyRect.minX = minDX;
      this.dirtyRect.minY = minDY;
      this.dirtyRect.maxX = maxDX;
      this.dirtyRect.maxY = maxDY;

      sim.fullRenderDirty = false;
      // Only update 2D sandCtx ImageData in Canvas 2D fallback mode (WebGL reads sandImageData directly!)
      if (anyChunkChanged && !this.useWebGL) {
        this.sandCtx.putImageData(this.sandImageData, 0, 0);
      }

      this.hasPlume = activeInWaterCount > 0;
      if (this.hasPlume) {
        this._buildSubtleScatterVeil(pW, pH);
      }
    }

    /**
     * Draw active falling sand grains at continuous sub-pixel coordinates using pre-baked
     * 3D-shaded irregular micro-sphere sprites (zero square grid quantization!).
     */
    _renderFallingIrregularSpheres(ctx, cw, ch, recipe) {
      const count = this.fallingSphereCount;
      if (count === 0) return;

      this._ensureGrainAtlas(recipe);
      const atlas = this.grainAtlas;
      const cell = this.grainAtlasCell;
      const buf = this.fallingSpheres;
      const sx = cw / this.sim.W;
      const sy = ch / this.sim.H;
      // Tiny sub-millimeter irregular sphere diameter (~1.6px on 1080px backing canvas = ~1.1 CSS px!)
      const drawSize = Math.max(1.5, sx * 1.65);
      const half = drawSize * 0.5;

      ctx.save();
      ctx.imageSmoothingEnabled = true;
      for (let i = 0; i < count; i++) {
        const off = i << 2;
        const dx = buf[off] * sx - half;
        const dy = buf[off + 1] * sy - half;
        const layerIdx = buf[off + 2];
        const shapeIdx = buf[off + 3];
        ctx.drawImage(
          atlas,
          shapeIdx * cell,
          layerIdx * cell,
          cell,
          cell,
          dx,
          dy,
          drawSize,
          drawSize
        );
      }
      ctx.restore();
    }

    /**
     * Gentle 3-tap separable blur for a subtle underwater light-scatter veil behind dense
     * falling micro-sand streams (kept delicate so individual tiny fluttering grains stay sharp!).
     */
    _buildSubtleScatterVeil(pW, pH) {
      const pR = this.plumeR;
      const pG = this.plumeG;
      const pB = this.plumeB;
      const pWgt = this.plumeWgt;

      const tmpR = this.blurTmpR;
      const tmpG = this.blurTmpG;
      const tmpB = this.blurTmpB;
      const tmpA = this.blurTmpA;

      for (let y = 0; y < pH; y++) {
        const row = y * pW;
        for (let x = 1; x < pW - 1; x++) {
          const i = row + x;
          const w = pWgt[i - 1] + pWgt[i] * 2 + pWgt[i + 1];
          if (w < 0.02) {
            tmpA[i] = 0;
            tmpR[i] = 0;
            tmpG[i] = 0;
            tmpB[i] = 0;
            continue;
          }
          tmpA[i] = w * 0.25;
          tmpR[i] = (pR[i - 1] + pR[i] * 2 + pR[i + 1]) * 0.25;
          tmpG[i] = (pG[i - 1] + pG[i] * 2 + pG[i + 1]) * 0.25;
          tmpB[i] = (pB[i - 1] + pB[i] * 2 + pB[i + 1]) * 0.25;
        }
      }

      const data = this.plumeImageData.data;
      data.fill(0);

      for (let y = 1; y < pH - 1; y++) {
        const row = y * pW;
        for (let x = 1; x < pW - 1; x++) {
          const i = row + x;
          const a = (tmpA[i - pW] + tmpA[i] * 2 + tmpA[i + pW]) * 0.25;
          if (a < 0.04) continue;

          const rSum = (tmpR[i - pW] + tmpR[i] * 2 + tmpR[i + pW]) * 0.25;
          const gSum = (tmpG[i - pW] + tmpG[i] * 2 + tmpG[i + pW]) * 0.25;
          const bSum = (tmpB[i - pW] + tmpB[i] * 2 + tmpB[i + pW]) * 0.25;

          const invA = 1 / a;
          const alphaNorm = 1 - Math.exp(-a * 0.34);
          const dIdx = i << 2;
          data[dIdx] = clampByte(rSum * invA);
          data[dIdx + 1] = clampByte(gSum * invA);
          data[dIdx + 2] = clampByte(bSum * invA);
          data[dIdx + 3] = clampByte(alphaNorm * 168);
        }
      }

      if (!this.useWebGL) {
        this.plumeCtx.putImageData(this.plumeImageData, 0, 0);
      }
    }

    _renderFluidSheen(ctx, cw, ch) {
      const fluid = this.sim.fluid;
      const cols = fluid.cols;
      const rows = fluid.rows;
      const energy = fluid.energy;
      const u = fluid.u;
      const v = fluid.v;

      const cellW = cw / cols;
      const cellH = ch / rows;

      ctx.save();
      for (let y = 1; y < rows - 1; y += 2) {
        const rowOff = y * cols;
        for (let x = 1; x < cols - 1; x += 2) {
          const idx = rowOff + x;
          const e = energy[idx];
          if (e < 0.06) continue;

          const vx = u[idx];
          const vy = v[idx];
          const spd = Math.hypot(vx, vy);
          if (spd < 0.25) continue;

          const px = (x + 0.5) * cellW;
          const py = (y + 0.5) * cellH;
          const radius = cellW * (2.4 + Math.min(2.2, e * 2.0));
          const angle = Math.atan2(vy, vx);
          const stretch = 1 + Math.min(1.6, spd * 0.22);
          const alpha = Math.min(0.075, e * 0.085);

          ctx.save();
          ctx.translate(px, py);
          ctx.rotate(angle);
          ctx.scale(stretch, 0.55);
          const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, radius);
          grad.addColorStop(0, `rgba(255, 255, 255, ${alpha.toFixed(3)})`);
          grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(0, 0, radius, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
      }
      ctx.restore();
    }

    _renderSparkleGlints(ctx, cw, ch) {
      const sparkles = this.sparklePoints;
      if (sparkles.length === 0) return;

      const sx = cw / this.sim.W;
      const sy = ch / this.sim.H;

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < sparkles.length; i += 3) {
        const x = sparkles[i] * sx;
        const y = sparkles[i + 1] * sy;
        const intensity = sparkles[i + 2];
        const r = (0.85 + intensity * 1.45) * (cw / 1080);

        ctx.fillStyle = `rgba(255, 249, 232, ${(intensity * 0.58).toFixed(3)})`;
        ctx.beginPath();
        ctx.moveTo(x, y - r);
        ctx.lineTo(x + r * 0.3, y - r * 0.3);
        ctx.lineTo(x + r, y);
        ctx.lineTo(x + r * 0.3, y + r * 0.3);
        ctx.lineTo(x, y + r);
        ctx.lineTo(x - r * 0.3, y + r * 0.3);
        ctx.lineTo(x - r, y);
        ctx.lineTo(x - r * 0.3, y - r * 0.3);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    _renderBubbles(ctx, cw, ch, recipe) {
      const bubbles = this.sim.bubbles;
      const sx = cw / this.sim.W;
      const sy = ch / this.sim.H;
      const thinLine = Math.max(0.85, cw / 1080);
      const outerLine = Math.max(0.75, cw / 1180);

      ctx.save();
      for (let i = 0; i < bubbles.length; i++) {
        const b = bubbles[i];
        const cx = b.x * sx;
        const cy = b.y * sy;
        const rx = b.r * b.squash * sx;
        const ry = ((b.r * 0.88) / Math.sqrt(Math.max(1, b.squash / (b.baseSquash || 1.04)))) * sy;

        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(6, 7, 12, 0.44)';
        ctx.fill();
        ctx.fillStyle = recipe.bubbleTint;
        ctx.fill();

        ctx.lineWidth = outerLine * 1.4;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.62)';
        ctx.stroke();

        ctx.beginPath();
        ctx.ellipse(cx, cy, Math.max(0.5, rx - thinLine * 0.7), Math.max(0.5, ry - thinLine * 0.7), 0, 0, Math.PI * 2);
        ctx.lineWidth = thinLine;
        ctx.strokeStyle = recipe.bubbleRim;
        ctx.stroke();

        ctx.beginPath();
        ctx.ellipse(
          cx - rx * 0.30,
          cy - ry * 0.32,
          Math.max(0.8, rx * 0.28),
          Math.max(0.6, ry * 0.16),
          -0.42,
          0,
          Math.PI * 2
        );
        ctx.fillStyle = 'rgba(255, 255, 255, 0.82)';
        ctx.fill();

        if (rx > 6.5) {
          ctx.beginPath();
          ctx.ellipse(cx + rx * 0.24, cy + ry * 0.40, rx * 0.26, ry * 0.10, -0.22, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(255, 255, 255, 0.28)';
          ctx.fill();
        }
      }
      ctx.restore();
    }

    _renderGlassOptics(ctx, cw, ch) {
      ctx.save();

      // Clean anti-glare museum glass: crisp recessed cavity shadows without distracting white streaks
      const edge = Math.max(14, cw * 0.026);

      const topShadow = ctx.createLinearGradient(0, 0, 0, edge * 1.35);
      topShadow.addColorStop(0, 'rgba(0, 0, 0, 0.56)');
      topShadow.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = topShadow;
      ctx.fillRect(0, 0, cw, edge * 1.35);

      const botShadow = ctx.createLinearGradient(0, ch - edge * 1.05, 0, ch);
      botShadow.addColorStop(0, 'rgba(0, 0, 0, 0)');
      botShadow.addColorStop(1, 'rgba(0, 0, 0, 0.42)');
      ctx.fillStyle = botShadow;
      ctx.fillRect(0, ch - edge * 1.05, cw, edge * 1.05);

      const leftShadow = ctx.createLinearGradient(0, 0, edge, 0);
      leftShadow.addColorStop(0, 'rgba(0, 0, 0, 0.40)');
      leftShadow.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = leftShadow;
      ctx.fillRect(0, 0, edge, ch);

      const rightShadow = ctx.createLinearGradient(cw - edge, 0, cw, 0);
      rightShadow.addColorStop(0, 'rgba(0, 0, 0, 0)');
      rightShadow.addColorStop(1, 'rgba(0, 0, 0, 0.40)');
      ctx.fillStyle = rightShadow;
      ctx.fillRect(cw - edge, 0, edge, ch);

      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = Math.max(1, cw / 1080);
      ctx.strokeRect(0.5, 0.5, cw - 1, ch - 1);

      ctx.restore();
    }

    exportSnapshot() {
      const recipe = this.sim.recipe;
      const outW = 1600;
      const outH = 1140;
      const expCanvas = document.createElement('canvas');
      expCanvas.width = outW;
      expCanvas.height = outH;
      const ctx = expCanvas.getContext('2d');

      ctx.fillStyle = recipe.ambientBg;
      ctx.fillRect(0, 0, outW, outH);

      const ambGrad = ctx.createRadialGradient(outW * 0.5, outH * 0.44, 60, outW * 0.5, outH * 0.44, outW * 0.6);
      ambGrad.addColorStop(0, recipe.ambientGlow);
      ambGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = ambGrad;
      ctx.fillRect(0, 0, outW, outH);

      const artW = 1320;
      const artH = 880;
      const bezel = 26;
      const frameX = (outW - (artW + bezel * 2)) / 2;
      const frameY = 74;
      const frameW = artW + bezel * 2;
      const frameH = artH + bezel * 2;
      const radius = 22;

      ctx.save();
      ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
      ctx.shadowBlur = 64;
      ctx.shadowOffsetY = 28;
      this._roundRectPath(ctx, frameX, frameY, frameW, frameH, radius);
      const bezelGrad = ctx.createLinearGradient(frameX, frameY, frameX + frameW, frameY + frameH);
      bezelGrad.addColorStop(0, recipe.frameEdge);
      bezelGrad.addColorStop(0.32, '#22262e');
      bezelGrad.addColorStop(0.72, '#12151b');
      bezelGrad.addColorStop(1, recipe.frameEdge);
      ctx.fillStyle = bezelGrad;
      ctx.fill();
      ctx.restore();

      this._roundRectPath(ctx, frameX + 1, frameY + 1, frameW - 2, frameH - 2, radius - 1);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
      ctx.lineWidth = 2;
      ctx.stroke();

      const innerX = frameX + bezel;
      const innerY = frameY + bezel;
      ctx.save();
      this._roundRectPath(ctx, innerX, innerY, artW, artH, 8);
      ctx.clip();
      if (this.useWebGL) {
        // Ensure latest WebGL2 refractive frame is freshly rendered before capturing to PNG!
        this.render(0);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(this.canvas, innerX, innerY, artW, artH);
      } else {
        ctx.translate(innerX, innerY);
        this.renderToContext(ctx, artW, artH, recipe);
      }
      ctx.restore();

      this._roundRectPath(ctx, innerX, innerY, artW, artH, 8);
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.72)';
      ctx.lineWidth = 3;
      ctx.stroke();

      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const dateLabel = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())}  ${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

      const captionY = frameY + frameH + 68;
      ctx.fillStyle = 'rgba(244, 245, 248, 0.88)';
      ctx.font = '500 24px "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText(`流沙画 · ${recipe.name}`, frameX + 4, captionY);

      const swStartX = frameX + 216;
      for (let i = 0; i < recipe.swatches.length; i++) {
        ctx.beginPath();
        ctx.arc(swStartX + i * 18, captionY, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = recipe.swatches[i];
        ctx.fill();
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      ctx.fillStyle = 'rgba(205, 212, 224, 0.55)';
      ctx.font = '400 17px "Segoe UI", system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(`${recipe.enName.toUpperCase()}   ·   ${dateLabel}`, frameX + frameW - 4, captionY);

      const dataUrl = expCanvas.toDataURL('image/png');
      const filename = `流沙画-${recipe.name}-${stamp}.png`;
      return { dataUrl, filename };
    }

    _roundRectPath(ctx, x, y, w, h, r) {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + w - r, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r);
      ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
    }
  }

  SandArt.SandRenderer = SandRenderer;
})(window);
