/**
 * Sand Art Frame — 1080×720 Ultra-Fine Micro-Silica Engine with Chunk Sleeping,
 * Buoyancy-Limited Settling & Rough-Surface Hydrodynamic Flutter
 *
 * Key physical & engineering features:
 *  - 1080×720 high-precision grid (~235,000 microscopic sub-pixel sand grains!)
 *  - 24×24 dirty-chunk spatial sleeping (Noita-style) for rock-solid 60fps at 235k+ grains
 *  - Explicit gravity vs. water buoyancy force: F_net ∝ (ρ_sand - ρ_water) / ρ_sand
 *  - Per-grain surface roughness & tumbling facet angle: water exerts asymmetric lateral lift
 *    and variable broadside drag so falling grains naturally flutter left & right!
 *  - Strict bottom-to-top spatial scan + Mohr-Coulomb wet-sand interlocking & horizontal shear
 *  - Tightly sealed pearl-foam micro-bubble shelf with focused breaches
 */
(function (global) {
  'use strict';

  const SandArt = (global.SandArt = global.SandArt || {});

  function clamp(val, min, max) {
    return val < min ? min : val > max ? max : val;
  }

  function clampByte(v) {
    return v < 0 ? 0 : v > 255 ? 255 : v | 0;
  }

  const IS_LITTLE_ENDIAN = (function () {
    const buf = new ArrayBuffer(4);
    new Uint32Array(buf)[0] = 0x0a0b0c0d;
    return new Uint8Array(buf)[0] === 0x0d;
  })();

  function packRGBA(r, g, b) {
    const cr = clampByte(r);
    const cg = clampByte(g);
    const cb = clampByte(b);
    return IS_LITTLE_ENDIAN
      ? (255 << 24) | (cb << 16) | (cg << 8) | cr
      : (cr << 24) | (cg << 16) | (cb << 8) | 255;
  }

  // Specific gravity (ρ_sand / ρ_water) and base surface roughness for the 4 mineral layers:
  // Net buoyancy factor = (ρ_s - 1.0) / ρ_s
  const LAYER_SPECIFIC_GRAVITY = [2.65, 2.15, 1.65, 1.38];
  const LAYER_ROUGHNESS = [0.68, 0.88, 1.15, 1.38];

  const CHUNK_SIZE = 24;

  class SandSimulation {
    constructor(width, height, recipe) {
      this.recipe = recipe || SandArt.RECIPES[0];
      this.frameCount = 0;
      this.simTime = 0;
      this.fluidSample = [0, 0];
      this.gravX = 0;
      this.gravY = 1;
      this.shakeAx = 0;
      this.shakeAy = 0;
      this.shakeEnergy = 0;
      this.bubbles = [];

      this._allocateGrid(width, height);
      this.resetWithCascade(this.recipe);
    }

    _allocateGrid(width, height) {
      // Snap dimensions cleanly to CHUNK_SIZE multiples (e.g. 1080×720 or 720×480)
      this.W = Math.round(width / CHUNK_SIZE) * CHUNK_SIZE;
      this.H = Math.round(height / CHUNK_SIZE) * CHUNK_SIZE;
      this.size = this.W * this.H;
      this.resScale = this.W / 450;

      // Chunk grid for Noita-style O(active) physics & dirty-chunk pixel rendering
      this.chunkSize = CHUNK_SIZE;
      this.chunkCols = this.W / CHUNK_SIZE;
      this.chunkRows = this.H / CHUNK_SIZE;
      this.numChunks = this.chunkCols * this.chunkRows;
      this.chunkActive = new Uint8Array(this.numChunks);
      this.chunkNext = new Uint8Array(this.numChunks);
      this.chunkRenderDirty = new Uint8Array(this.numChunks);
      this.fullRenderDirty = true;

      // Denser Eulerian fluid grid (120×80 for 1080×720) for silky, fine-grained vortex curls
      const fCols = Math.max(60, Math.min(120, Math.round(this.W / 9)));
      const fRows = Math.max(40, Math.min(80, Math.round(this.H / 9)));
      this.fluid = new SandArt.FluidGrid(fCols, fRows);

      this.occ = new Int32Array(this.size);
      this.bubbleMask = new Uint8Array(this.size);

      // ~39% max capacity (~303k slots for 1080×720; ~235k grains spawned!)
      this.maxGrains = Math.floor(this.size * 0.40);
      this.count = 0;

      const N = this.maxGrains;
      this.gx = new Int16Array(N);
      this.gy = new Int16Array(N);
      this.px = new Float32Array(N);
      this.py = new Float32Array(N);
      this.vx = new Float32Array(N);
      this.vy = new Float32Array(N);
      this.layer = new Uint8Array(N);
      // Effective net gravitational-buoyant factor: (ρ_sand - ρ_water) / ρ_sand
      this.effGravity = new Float32Array(N);
      // Per-grain rough-surface facet angle, irregularity & tumble spin rate for realistic lateral flutter
      this.grainAngle = new Float32Array(N);
      this.grainRoughness = new Float32Array(N);
      this.grainSpin = new Float32Array(N);

      this.shimmer = new Float32Array(N);
      this.shimmerPhase = new Float32Array(N);
      this.settled = new Uint8Array(N);
      this.stepStamp = new Uint32Array(N);
      this.inWater = new Uint8Array(N);

      // Pre-packed 32-bit velvety mineral lighting tables
      this.colBase32 = new Uint32Array(N);
      this.colLit32 = new Uint32Array(N);
      this.colDark32 = new Uint32Array(N);
      this.colGlint32 = new Uint32Array(N);
      this.colMist32 = new Uint32Array(N);
      this.rRaw = new Uint8Array(N);
      this.gRaw = new Uint8Array(N);
      this.bRaw = new Uint8Array(N);
    }

    _wakeCell(x, y, targetChunks) {
      const cCols = this.chunkCols;
      const cRows = this.chunkRows;
      const cx = (x / CHUNK_SIZE) | 0;
      const cy = (y / CHUNK_SIZE) | 0;
      const idx = cy * cCols + cx;
      targetChunks[idx] = 1;
      this.chunkRenderDirty[idx] = 1;

      const lx = x - cx * CHUNK_SIZE;
      const ly = y - cy * CHUNK_SIZE;
      const hasL = lx <= 2 && cx > 0;
      const hasR = lx >= CHUNK_SIZE - 3 && cx < cCols - 1;
      const hasU = ly <= 2 && cy > 0;
      const hasD = ly >= CHUNK_SIZE - 3 && cy < cRows - 1;

      if (hasL) {
        targetChunks[idx - 1] = 1;
        this.chunkRenderDirty[idx - 1] = 1;
      }
      if (hasR) {
        targetChunks[idx + 1] = 1;
        this.chunkRenderDirty[idx + 1] = 1;
      }
      if (hasU) {
        targetChunks[idx - cCols] = 1;
        // Also wake upper chunk in chunkActive on the CURRENT frame so our bottom-to-top scan
        // immediately resolves sand directly above without any 1-frame horizontal chunk seam!
        this.chunkActive[idx - cCols] = 1;
        this.chunkRenderDirty[idx - cCols] = 1;
        if (hasL) {
          targetChunks[idx - cCols - 1] = 1;
          this.chunkActive[idx - cCols - 1] = 1;
          this.chunkRenderDirty[idx - cCols - 1] = 1;
        }
        if (hasR) {
          targetChunks[idx - cCols + 1] = 1;
          this.chunkActive[idx - cCols + 1] = 1;
          this.chunkRenderDirty[idx - cCols + 1] = 1;
        }
      }
      if (hasD) {
        targetChunks[idx + cCols] = 1;
        this.chunkRenderDirty[idx + cCols] = 1;
        if (hasL) targetChunks[idx + cCols - 1] = 1;
        if (hasR) targetChunks[idx + cCols + 1] = 1;
      }
    }

    _wakeAllChunks() {
      this.chunkActive.fill(1);
      this.chunkNext.fill(1);
      this.chunkRenderDirty.fill(1);
      this.fullRenderDirty = true;
    }

    setResolution(width, height) {
      if (this.W === width && this.H === height) return;
      this._allocateGrid(width, height);
      this.resetWithCascade(this.recipe);
    }

    setRecipe(recipe) {
      this.recipe = recipe;
      this.resetWithCascade(recipe);
    }

    /**
     * Initialize a razor-fine 1080×720 cascade:
     *  - Tightly sealed ~150-bead pearl-foam micro-bubble shelf with 3 narrow breaches
     *  - Fine undulating marbled upper sand reservoir
     *  - Crisp ~35° organic striated triangular peaks along the bottom
     *  - 3 dense, cohesive fluttering fine-sand streams already pouring down
     */
    resetWithCascade(recipe) {
      const W = this.W;
      const H = this.H;
      const sc = this.resScale;
      this.recipe = recipe || this.recipe;
      this.occ.fill(0);
      this.bubbleMask.fill(0);
      this.fluid.clear();
      this.count = 0;
      this.shakeAx = 0;
      this.shakeAy = 0;
      this.shakeEnergy = 0;
      this.gravX = 0;
      this.gravY = 1;

      // 1. Build delicate, tightly sealed pearl-foam micro-bubble lace shelf
      // Randomize breach count (2 or 3) and horizontal positions cleanly on every refresh!
      this.bubbles = [];
      const bandY = H * (0.39 + Math.random() * 0.04);
      const breachCount = Math.random() < 0.5 ? 2 : 3;
      const breaches = this._generateRandomBreaches(breachCount);
      const breachHalfW = 0.0095; // Tight breach (~20 ultra-fine grains wide at 1080px)

      // Iconic medium elongated oval guard bubbles flanking each randomized drainage breach
      for (let b = 0; b < breaches.length; b++) {
        const bx = breaches[b];
        const side = Math.random() < 0.5 ? 1 : -1;
        this.bubbles.push({
          x: (bx + side * 0.026) * W,
          y: bandY + (Math.random() - 0.5) * 1.8 * sc,
          r: (5.8 + Math.random() * 1.4) * sc,
          vx: 0,
          vy: 0,
          squash: 1.32,
          baseSquash: 1.28,
          wobblePhase: Math.random() * Math.PI * 2,
          sandLoad: 0.65,
        });
      }

      // Dynamically build bubble-shelf segments between the randomized breaches
      const segments = [];
      let segStart = 0.010;
      for (let b = 0; b < breaches.length; b++) {
        const segEnd = breaches[b] - breachHalfW;
        if (segEnd - segStart > 0.02) {
          segments.push([segStart, segEnd]);
        }
        segStart = breaches[b] + breachHalfW;
      }
      if (0.990 - segStart > 0.02) {
        segments.push([segStart, 0.990]);
      }

      const shelfWavePhase = Math.random() * Math.PI * 2;
      for (let s = 0; s < segments.length; s++) {
        const [xMin, xMax] = segments[s];
        let cursorX = xMin;
        while (cursorX < xMax && this.bubbles.length < 124) {
          const rNorm = 2.6 + Math.random() * 1.8;
          const rPx = rNorm * sc;
          const bx = cursorX * W + rPx * 0.85;
          if (bx + rPx * 0.5 > xMax * W) break;

          let overlapsGuard = false;
          for (let k = 0; k < breaches.length; k++) {
            const g = this.bubbles[k];
            if (Math.hypot(bx - g.x, bandY - g.y) < (g.r + rPx) * 0.82) {
              overlapsGuard = true;
              break;
            }
          }

          if (!overlapsGuard) {
            const waveY = Math.sin(cursorX * Math.PI * 6 + shelfWavePhase) * 1.8 * sc;
            this.bubbles.push({
              x: bx,
              y: bandY + waveY + (Math.random() - 0.5) * 2.2 * sc,
              r: rPx,
              vx: 0,
              vy: 0,
              squash: 1.06,
              baseSquash: 1.02 + Math.random() * 0.10,
              wobblePhase: Math.random() * Math.PI * 2,
              sandLoad: 0.65,
            });
          }

          cursorX += (rPx * 1.50) / W;
        }

        // Staggered under-foam row sealing micro-gaps cleanly
        let subX = xMin + 0.008;
        while (subX < xMax - 0.006 && this.bubbles.length < 168) {
          const rNorm = 2.0 + Math.random() * 1.6;
          const rPx = rNorm * sc;
          const bx = subX * W;
          const waveY = Math.sin(subX * Math.PI * 6 + shelfWavePhase) * 1.8 * sc;
          this.bubbles.push({
            x: bx,
            y: bandY + waveY + (3.2 + Math.random() * 2.5) * sc,
            r: rPx,
            vx: 0,
            vy: 0,
            squash: 1.04,
            baseSquash: 1.0 + Math.random() * 0.08,
            wobblePhase: Math.random() * Math.PI * 2,
            sandLoad: 0.60,
          });
          subX += (rPx * 1.92 + Math.random() * 2.0 * sc) / W;
        }
      }

      this._rasterizeBubbles();

      // 2. Smooth natural sphere-packed starter dunes dynamically aligned beneath the randomized breaches
      const bottomHeights = new Float32Array(W);
      let maxBottomH = 0;
      const peakSpecs = [];
      for (let b = 0; b < breaches.length; b++) {
        peakSpecs.push({
          cx: breaches[b],
          h: 31 + Math.random() * 15,
          slope: 0.52 + Math.random() * 0.06,
          round: 13 + Math.random() * 4,
        });
      }
      // Gentle subtle edge shoulder mounds so corners feel grounded
      peakSpecs.push({ cx: 0.05 + Math.random() * 0.04, h: 14 + Math.random() * 6, slope: 0.48, round: 12 });
      peakSpecs.push({ cx: 0.91 + Math.random() * 0.04, h: 14 + Math.random() * 6, slope: 0.48, round: 12 });

      for (let x = 0; x < W; x++) {
        let bestH = 7 * sc;
        for (let p = 0; p < peakSpecs.length; p++) {
          const pk = peakSpecs[p];
          const distPx = Math.abs(x - pk.cx * W);
          const rCurv = pk.round * sc;
          const smoothDist = Math.sqrt(distPx * distPx + rCurv * rCurv) - rCurv;
          const h = pk.h * sc - smoothDist * pk.slope;
          if (h > bestH) bestH = h;
        }
        bottomHeights[x] = bestH;
        if (bestH > maxBottomH) maxBottomH = bestH;
      }

      const bottomStartY = Math.max(0, H - 1 - Math.ceil(maxBottomH));
      const stripePhaseOffset = Math.random() * 4;
      for (let y = H - 1; y >= bottomStartY; y--) {
        for (let x = 0; x < W; x++) {
          const distFromBottom = H - 1 - y;
          const maxH = bottomHeights[x];
          if (distFromBottom > maxH) continue;

          const depthFromCrest = maxH - distFromBottom;
          const organicNoise =
            Math.sin(x * (0.05 / sc) + depthFromCrest * (0.08 / sc) + shelfWavePhase) * 0.26 +
            (Math.random() - 0.5) * 0.45;
          const stripePhase = depthFromCrest / (4.6 * sc) + organicNoise + stripePhaseOffset;
          const band = ((stripePhase % 4) + 4) % 4;
          const rMix = Math.random();
          let layerIdx;
          if (depthFromCrest < 2.4 * sc) {
            layerIdx = rMix < 0.62 ? 2 : rMix < 0.88 ? 3 : 1;
          } else if (band < 1.35) {
            layerIdx = rMix < 0.82 ? 2 : 1;
          } else if (band < 2.65) {
            layerIdx = rMix < 0.82 ? 1 : rMix < 0.94 ? 2 : 0;
          } else if (band < 3.25) {
            layerIdx = rMix < 0.62 ? 3 : 2;
          } else {
            layerIdx = rMix < 0.78 ? 0 : 1;
          }

          this._spawnGrain(x, y, layerIdx, true);
        }
      }

      // 3. Rich upper sand reservoir with randomized sweeping velvety diagonal strata
      const topLimitY = Math.round(24 * sc);
      const bandBottomY = Math.floor(bandY + 2 * sc);
      const upperPhase1 = Math.random() * Math.PI * 2;
      const upperPhase2 = Math.random() * Math.PI * 2;
      const marbleTilt = (Math.random() < 0.5 ? 1 : -1) * (1.2 + Math.random() * 0.5);
      const marbleShift = Math.random();

      const upperTopY = new Float32Array(W);
      let minUpperY = bandBottomY;
      for (let x = 0; x < W; x++) {
        const nx = x / W;
        let dip = 0;
        for (let b = 0; b < breaches.length; b++) {
          const d = (nx - breaches[b]) / 0.052;
          dip += 13 * Math.exp(-d * d);
        }
        const ty =
          topLimitY +
          (14 +
            dip +
            9 * Math.sin(nx * Math.PI * 2.5 + upperPhase1) +
            5 * Math.cos(nx * Math.PI * 5.6 + upperPhase2)) *
            sc;
        upperTopY[x] = ty;
        if (ty < minUpperY) minUpperY = ty;
      }

      const minYInt = Math.max(4, Math.floor(minUpperY));
      const reserveForStreams = Math.round(2800 * sc * sc);
      for (let y = bandBottomY; y >= minYInt && this.count < this.maxGrains - reserveForStreams; y--) {
        const leftToRight = (y & 1) === 0;
        for (let step = 0; step < W && this.count < this.maxGrains - reserveForStreams; step++) {
          const x = leftToRight ? step : W - 1 - step;
          if (y < upperTopY[x]) continue;

          const idx = y * W + x;
          if (this.occ[idx] !== 0 || this.bubbleMask[idx] !== 0) continue;

          const nx = x / W;
          const ny = (bandBottomY - y) / Math.max(1, bandBottomY - topLimitY);
          const swirl =
            ny * 2.8 +
            nx * marbleTilt +
            marbleShift +
            0.32 * Math.sin(nx * 11.5 + ny * 3.8 + upperPhase1) +
            0.16 * Math.cos(nx * 21.0 - ny * 6.2 + upperPhase2);
          const band = ((swirl % 1) + 1) % 1;
          const rNoise = Math.random();

          let layerIdx;
          if (band < 0.25) {
            layerIdx = rNoise < 0.90 ? 0 : 1;
          } else if (band < 0.58) {
            layerIdx = rNoise < 0.88 ? 1 : rNoise < 0.95 ? 2 : 0;
          } else if (band < 0.88) {
            layerIdx = rNoise < 0.88 ? 2 : rNoise < 0.95 ? 1 : 3;
          } else {
            layerIdx = rNoise < 0.78 ? 3 : 2;
          }

          this._spawnGrain(x, y, layerIdx, false);
        }
      }

      // 4. Seed 3 cohesive, fine-grained fluttering sand streams already descending from the breaches
      const coreHalfW = Math.max(1, Math.round(1.5 * sc));
      for (let b = 0; b < breaches.length; b++) {
        const cx = Math.floor(breaches[b] * W);
        const peakTopY = Math.floor(H - 1 - bottomHeights[cx]);
        for (let y = Math.floor(bandY + 2 * sc); y < peakTopY - 2 && this.count < this.maxGrains; y++) {
          const tFall = (y - bandY) / Math.max(1, peakTopY - bandY);
          // Natural gradual widening as rough grains flutter left & right on the way down
          const spreadW = coreHalfW + Math.round(tFall * 5.5 * sc);

          for (let wOff = -spreadW; wOff <= spreadW; wOff++) {
            const normDist = wOff / Math.max(1, spreadW);
            // High density in the cohesive central falling stream, soft fluttering veil at edges
            const prob = Math.exp(-normDist * normDist * 2.8) * (0.86 - tFall * 0.28);
            if (Math.random() > prob) continue;
            const jitterX = cx + wOff;
            if (jitterX < 2 || jitterX >= W - 2) continue;
            const idx = y * W + jitterX;
            if (this.occ[idx] === 0 && this.bubbleMask[idx] === 0) {
              // Heavier grains stay slightly tighter near core; lighter grains flutter wider!
              const layerIdx =
                Math.abs(normDist) > 0.55
                  ? Math.random() < 0.65
                    ? 2
                    : 3
                  : (b + Math.floor(tFall * 4.5)) % 4;
              this._spawnGrain(jitterX, y, layerIdx, false);
              const gi = this.count - 1;
              this.inWater[gi] = 1;
              this.vy[gi] = (0.35 + this.effGravity[gi] * 0.45) * sc;
              this.vx[gi] = (Math.random() - 0.5) * 0.35 * sc;
            }
          }
        }
      }

      this._wakeAllChunks();
    }

    /**
     * Generate 2 or 3 aesthetically balanced random horizontal breach positions in [0.15..0.85]
     * with clean minimum separation so streams never collide awkwardly or hug the glass frame edges.
     */
    _generateRandomBreaches(count) {
      const minX = 0.16;
      const maxX = 0.84;
      const minGap = count === 2 ? 0.24 : 0.19;
      const positions = [];

      for (let attempt = 0; attempt < 120 && positions.length < count; attempt++) {
        const candidate = minX + Math.random() * (maxX - minX);
        let ok = true;
        for (let i = 0; i < positions.length; i++) {
          if (Math.abs(candidate - positions[i]) < minGap) {
            ok = false;
            break;
          }
        }
        if (ok) positions.push(candidate);
      }

      // Guaranteed well-spaced fallback if random sampling ever hits edge cases
      while (positions.length < count) {
        positions.push(0.22 + (positions.length / Math.max(1, count - 1)) * 0.56);
      }
      positions.sort((a, b) => a - b);
      return positions;
    }

    _spawnGrain(x, y, layerIdx, isSettled) {
      const i = this.count;
      if (i >= this.maxGrains) return;
      const idx = y * this.W + x;
      if (this.occ[idx] !== 0) return;

      const spec = this.recipe.layers[layerIdx];
      const v = spec.variance;
      const jitter = (Math.random() - 0.5) * 2 * v;
      const micro = (Math.random() - 0.5) * 2.2;

      const r = clampByte(spec.color[0] + jitter + micro);
      const g = clampByte(spec.color[1] + jitter);
      const b = clampByte(spec.color[2] + jitter - micro * 0.5);

      // Authentic gravity vs. buoyancy net downward factor: (ρ_s - ρ_w) / ρ_s
      const rhoS = LAYER_SPECIFIC_GRAVITY[layerIdx] * (0.94 + Math.random() * 0.12);
      const effGrav = (rhoS - 1.0) / rhoS; // ~0.62 (heavy) down to ~0.27 (fine mica)

      // Unique rough-surface geometry & tumbling rate per grain -> natural asymmetric lateral flutter!
      const baseRough = LAYER_ROUGHNESS[layerIdx];
      const roughness = baseRough * (0.65 + Math.random() * 0.75);
      const spinSign = Math.random() < 0.5 ? -1 : 1;
      const spinRate = spinSign * (1.8 + Math.random() * 3.8);

      this.gx[i] = x;
      this.gy[i] = y;
      this.px[i] = x + 0.5;
      this.py[i] = y + 0.5;
      this.vx[i] = 0;
      this.vy[i] = 0;
      this.layer[i] = layerIdx;
      this.effGravity[i] = effGrav;
      this.grainAngle[i] = Math.random() * Math.PI * 2;
      this.grainRoughness[i] = roughness;
      this.grainSpin[i] = spinRate;

      this.shimmer[i] = spec.shimmer * (0.65 + Math.random() * 0.35);
      this.shimmerPhase[i] = Math.random() * Math.PI * 2;
      this.settled[i] = isSettled ? 1 : 0;
      this.stepStamp[i] = 0;
      this.inWater[i] = 0;

      this.rRaw[i] = r;
      this.gRaw[i] = g;
      this.bRaw[i] = b;

      this.colBase32[i] = packRGBA(r, g, b);
      this.colLit32[i] = packRGBA(r + 14, g + 14, b + 13);
      this.colDark32[i] = packRGBA(r - 5, g - 5, b - 4);
      this.colGlint32[i] = packRGBA(r + 74, g + 70, b + 60);

      // Subtle luminous scatter when suspended in liquid (keeps fine grain color authentic & crisp)
      const mt = this.recipe.mistTint || [246, 244, 250];
      const mix = layerIdx === 2 ? 0.32 : layerIdx === 3 ? 0.24 : 0.26;
      this.colMist32[i] = packRGBA(
        r + (mt[0] - r) * mix,
        g + (mt[1] - g) * mix,
        b + (mt[2] - b) * mix
      );

      this.occ[idx] = i + 1;
      this.count = i + 1;
    }

    rotate180() {
      const W = this.W;
      const H = this.H;
      const sc = this.resScale;
      this.occ.fill(0);

      for (let i = 0; i < this.count; i++) {
        const nx = W - 1 - this.gx[i];
        const ny = H - 1 - this.gy[i];
        this.gx[i] = nx;
        this.gy[i] = ny;
        this.px[i] = W - this.px[i];
        this.py[i] = H - this.py[i];
        this.vx[i] = -this.vx[i] * 0.35;
        this.vy[i] = -this.vy[i] * 0.35;
        this.settled[i] = 0;
        this.inWater[i] = 0;
        this.occ[ny * W + nx] = i + 1;
      }

      for (let b = 0; b < this.bubbles.length; b++) {
        const bub = this.bubbles[b];
        bub.x = W - bub.x;
        bub.y = H - bub.y;
        bub.vx = (Math.random() - 0.5) * 1.1 * sc;
        bub.vy = -0.78 * sc;
        bub.x = clamp(bub.x + (Math.random() - 0.5) * 8 * sc, bub.r * 1.15, W - bub.r * 1.15);
        bub.sandLoad = 0;
      }

      this.fluid.rotate180();
      this._rasterizeBubbles();
      this._wakeAllChunks();
    }

    /**
     * Generate 2 or 3 aesthetically balanced random horizontal breach positions in [0.15..0.85]
     * with clean minimum separation so streams never collide awkwardly or hug the glass frame edges.
     */
    _generateRandomBreaches(count) {
      const minX = 0.16;
      const maxX = 0.84;
      const minGap = count === 2 ? 0.24 : 0.19;
      const positions = [];

      for (let attempt = 0; attempt < 120 && positions.length < count; attempt++) {
        const candidate = minX + Math.random() * (maxX - minX);
        let ok = true;
        for (let i = 0; i < positions.length; i++) {
          if (Math.abs(candidate - positions[i]) < minGap) {
            ok = false;
            break;
          }
        }
        if (ok) positions.push(candidate);
      }

      // Guaranteed well-spaced fallback if random sampling ever hits edge cases
      while (positions.length < count) {
        positions.push(0.22 + (positions.length / Math.max(1, count - 1)) * 0.56);
      }
      positions.sort((a, b) => a - b);
      return positions;
    }

    stirWater(nx, ny, dx, dy) {
      this.fluid.addStirImpulse(nx, ny, dx, dy, 6.2);
    }

    applyShakeImpulse(ax, ay) {
      this.shakeAx = clamp(this.shakeAx + ax, -14, 14);
      this.shakeAy = clamp(this.shakeAy + ay, -14, 14);
      const mag = Math.hypot(ax, ay);
      this.shakeEnergy = Math.min(1, this.shakeEnergy + mag * 0.18);
      if (mag > 0.08) {
        this.fluid.addShakeSlosh(ax * 0.85, ay * 0.85);
      }
    }

    triggerGentleShake() {
      const angle = (Math.random() - 0.5) * 1.4;
      this.applyShakeImpulse(Math.sin(angle) * 5.5, -Math.cos(angle) * 4.8);
      for (let b = 0; b < this.bubbles.length; b++) {
        this.bubbles[b].vx += (Math.random() - 0.5) * 2.4 * this.resScale;
        this.bubbles[b].vy += (Math.random() - 0.5) * 2.0 * this.resScale;
      }
    }

    step(dt) {
      const safeDt = Math.min(dt, 0.033);
      this.frameCount++;
      this.simTime += safeDt;

      this.fluid.step(safeDt);
      this._stepBubbles(safeDt);
      this._rasterizeBubbles();
      this._evictSandFromBubbles();
      this._wakeFluidAndBubbleChunks();
      this._stepSand(safeDt);

      this.shakeAx *= 0.72;
      this.shakeAy *= 0.72;
      if (Math.abs(this.shakeAx) < 0.01) this.shakeAx = 0;
      if (Math.abs(this.shakeAy) < 0.01) this.shakeAy = 0;
      this.shakeEnergy *= 0.92;
    }

    /**
     * Activate chunks touched by active water currents, moving bubbles, or frame shear.
     */
    _wakeFluidAndBubbleChunks() {
      const cCols = this.chunkCols;
      const cRows = this.chunkRows;
      const active = this.chunkActive;
      const dirty = this.chunkRenderDirty;

      // 1. Frame shear/shake activates all chunks cleanly
      if (Math.abs(this.shakeAx) > 0.42 || this.shakeAy < -0.52 || Math.hypot(this.shakeAx, this.shakeAy) > 2.2) {
        active.fill(1);
        dirty.fill(1);
        return;
      }

      // 2. Active fluid cells wake a full 3×3 chunk halo so horizontal stirring NEVER tears
      // razor-straight seams along 24px chunk boundaries!
      const fluid = this.fluid;
      if (fluid.maxSpeed > 0.22) {
        const fCols = fluid.cols;
        const fRows = fluid.rows;
        const fSpd = fluid.speed;
        const scaleX = cCols / fCols;
        const scaleY = cRows / fRows;
        for (let fy = 0; fy < fRows; fy++) {
          const fRow = fy * fCols;
          const cyBase = Math.min(cRows - 1, (fy * scaleY) | 0);
          const cyMin = Math.max(0, cyBase - 1);
          const cyMax = Math.min(cRows - 1, cyBase + 1);
          for (let fx = 0; fx < fCols; fx++) {
            if (fSpd[fRow + fx] > 0.24) {
              const cxBase = Math.min(cCols - 1, (fx * scaleX) | 0);
              const cxMin = Math.max(0, cxBase - 1);
              const cxMax = Math.min(cCols - 1, cxBase + 1);
              for (let cy = cyMin; cy <= cyMax; cy++) {
                const row = cy * cCols;
                for (let cx = cxMin; cx <= cxMax; cx++) {
                  active[row + cx] = 1;
                  dirty[row + cx] = 1;
                }
              }
            }
          }
        }
      }

      // 3. Any moving bubble wakes its bounding chunks (+1 chunk margin above/below for sand trickle)
      const bubbles = this.bubbles;
      for (let i = 0; i < bubbles.length; i++) {
        const b = bubbles[i];
        if (Math.abs(b.vx) + Math.abs(b.vy) > 0.02 || b.sandLoad > 0.05) {
          const rx = b.r * b.squash + 6;
          const ry = b.r + 8;
          const cMinX = Math.max(0, ((b.x - rx) / CHUNK_SIZE) | 0);
          const cMaxX = Math.min(cCols - 1, ((b.x + rx) / CHUNK_SIZE) | 0);
          const cMinY = Math.max(0, ((b.y - ry) / CHUNK_SIZE) | 0);
          const cMaxY = Math.min(cRows - 1, ((b.y + ry) / CHUNK_SIZE) | 0);
          for (let cy = cMinY; cy <= cMaxY; cy++) {
            const row = cy * cCols;
            for (let cx = cMinX; cx <= cMaxX; cx++) {
              active[row + cx] = 1;
              dirty[row + cx] = 1;
            }
          }
        }
      }
    }

    _stepBubbles(dt) {
      const W = this.W;
      const H = this.H;
      const sc = this.resScale;
      const bubbles = this.bubbles;
      const n = bubbles.length;
      const sample = this.fluidSample;
      const shakeMag = Math.hypot(this.shakeAx, this.shakeAy);

      for (let i = 0; i < n; i++) {
        const b = bubbles[i];
        const rx = b.r * (b.baseSquash || 1.05);
        const ry = b.r * 0.88;

        const probeDepth = Math.round(16 * sc);
        const stepSample = Math.max(3, Math.round(2.5 * sc));
        const x0 = Math.max(0, Math.floor(b.x - rx * 0.95));
        const x1 = Math.min(W - 1, Math.ceil(b.x + rx * 0.95));
        const y0 = Math.max(0, Math.floor(b.y - ry - probeDepth));
        const y1 = Math.max(0, Math.floor(b.y - ry + 2 * sc));

        let sandHits = 0;
        let totalSamples = 0;
        for (let sy = y0; sy <= y1; sy += stepSample) {
          const row = sy * W;
          for (let sx = x0; sx <= x1; sx += stepSample) {
            totalSamples++;
            if (this.occ[row + sx] !== 0) sandHits++;
          }
        }
        const load = totalSamples > 0 ? sandHits / totalSamples : 0;
        b.sandLoad = load > b.sandLoad ? b.sandLoad * 0.55 + load * 0.45 : b.sandLoad * 0.88 + load * 0.12;

        // Fluid coupling — cursor vortices sweep bubbles smoothly through open water
        this.fluid.sample(b.x / W, b.y / H, sample);
        b.vx += (sample[0] * 0.56 * sc - b.vx) * 0.14;
        b.vy += (sample[1] * 0.56 * sc - b.vy) * 0.14;

        // Always-positive air buoyancy: hovers steadily under upper sand blanket, floats up when clear
        const sizeFactor = 0.65 + (b.r / (6 * sc)) * 0.45;
        const buoyancy = 0.072 * sc * sizeFactor;
        const inUpperHalf = b.y < H * 0.56;
        let netBuoyancy;
        if (inUpperHalf && b.sandLoad > 0.16) {
          netBuoyancy = Math.max(0.0015 * sc, buoyancy * (1 - b.sandLoad * 1.06));
          if (b.vy < 0 && shakeMag < 0.8) {
            b.vy *= 0.58;
          }
        } else if (!inUpperHalf && b.sandLoad > 0.24) {
          netBuoyancy = buoyancy * 0.72;
        } else {
          netBuoyancy = buoyancy;
        }

        b.vx -= this.gravX * netBuoyancy;
        b.vy -= this.gravY * netBuoyancy;

        // True Archimedes buoyant inverse inertia during frame shaking:
        // Air is lighter than water while sand is heavier, so shaking naturally separates bubbles
        // AWAY from the flung sand toward the open-water side instead of driving bubbles into sand!
        if (shakeMag > 0.05) {
          b.vx += (-this.shakeAx * 0.14 + (Math.random() - 0.5) * shakeMag * 0.06) * sc;
          // Strongly resist downward plunges into the bottom sand bed
          const invAy = -this.shakeAy * 0.10;
          b.vy += (invAy < 0 ? invAy : invAy * 0.25) * sc;
        }

        // Never allow bubbles to plunge rapidly downward into sand
        if (b.vy > 0.18 * sc) {
          b.vy *= 0.55;
        }

        b.wobblePhase += dt * (2.6 + (i % 7) * 0.3);
        if (b.sandLoad < 0.15 && Math.abs(b.vy) > 0.08 * sc) {
          b.vx += Math.sin(b.wobblePhase) * 0.014 * sc;
        }
      }

      for (let i = 0; i < n; i++) {
        const a = bubbles[i];
        const aSq = a.baseSquash || 1.05;
        for (let j = i + 1; j < n; j++) {
          const b = bubbles[j];
          const bSq = b.baseSquash || 1.05;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const minDistX = a.r * aSq + b.r * bSq;
          const minDistY = (a.r + b.r) * 0.88;
          if (Math.abs(dx) > minDistX * 1.08 || Math.abs(dy) > minDistY * 1.08) continue;

          const normDist = Math.hypot(dx / minDistX, dy / minDistY);
          if (normDist < 1.04 && normDist > 1e-4) {
            const overlap = 1.04 - normDist;
            const nx = dx / (normDist * minDistX + 1e-4);
            const ny = dy / (normDist * minDistY + 1e-4);
            const push = overlap * 0.34;
            a.vx -= nx * push * minDistX * 0.14;
            a.vy -= ny * push * minDistY * 0.14;
            b.vx += nx * push * minDistX * 0.14;
            b.vy += ny * push * minDistY * 0.14;
          }
        }
      }

      // Integrate positions with SOLID SAND-BED COLLISION so bubbles stay in open water / at the
      // sand-water interface and NEVER plow into compacted sand piles when shaking!
      const maxSpd = (shakeMag > 1.2 ? 3.2 : 1.9) * sc;
      const wallPad = 1.5 * sc;
      const occ = this.occ;
      const settledArr = this.settled;
      const probeAngles = 12;
      const angleStep = (Math.PI * 2) / probeAngles;

      for (let i = 0; i < n; i++) {
        const b = bubbles[i];
        b.vx *= 0.88;
        b.vy *= 0.88;

        const spd = Math.hypot(b.vx, b.vy);
        if (spd > maxSpd) {
          b.vx = (b.vx / spd) * maxSpd;
          b.vy = (b.vy / spd) * maxSpd;
        }

        const rx = b.r * (b.baseSquash || 1.05);
        const ry = b.r * 0.88;

        // Test candidate next position against dense/packed sand grains
        const candX = clamp(b.x + b.vx, rx + wallPad, W - rx - wallPad);
        const candY = clamp(b.y + b.vy, ry + wallPad, H - ry - wallPad);

        let sandContactX = 0;
        let sandContactY = 0;
        let packedHits = 0;
        let anySandHits = 0;

        for (let k = 0; k < probeAngles; k++) {
          const ang = k * angleStep;
          const ca = Math.cos(ang);
          const sa = Math.sin(ang);
          const px = clamp(Math.round(candX + ca * rx * 0.92), 0, W - 1);
          const py = clamp(Math.round(candY + sa * ry * 0.92), 0, H - 1);
          const gVal = occ[py * W + px];
          if (gVal !== 0) {
            anySandHits++;
            // Compacted / dense sand (settled or surrounded by sand) acts as a firm barrier to air bubbles
            const isSettled = settledArr[gVal - 1] === 1;
            const weight = isSettled ? 1.5 : 0.75;
            if (isSettled) packedHits++;
            sandContactX += ca * weight;
            sandContactY += sa * weight;
          }
        }

        // Also check bubble center
        const centerVal = occ[Math.round(candY) * W + Math.round(candX)];
        const centerInSand = centerVal !== 0;

        if (centerInSand || packedHits >= 2 || anySandHits >= 4) {
          // Compute outward normal pointing AWAY from sand toward open water
          let outX = -sandContactX;
          let outY = -sandContactY;
          const outLen = Math.hypot(outX, outY);

          if (outLen > 0.05) {
            outX /= outLen;
            outY /= outLen;
            // Remove velocity component heading INTO the sand bed; preserve tangential slide along surface!
            const vn = b.vx * outX + b.vy * outY;
            if (vn < 0) {
              b.vx -= outX * vn * 1.18;
              b.vy -= outY * vn * 1.18;
            }
            // Gently expel bubble out of sand contact along the open-water normal
            const pushDist = (centerInSand ? 0.85 : 0.35) * sc;
            b.x = clamp(b.x + b.vx * 0.45 + outX * pushDist, rx + wallPad, W - rx - wallPad);
            b.y = clamp(b.y + b.vy * 0.45 + outY * pushDist, ry + wallPad, H - ry - wallPad);
          } else {
            // Completely surrounded on all sides -> float directly upward out of the sand!
            b.vx *= 0.35;
            b.vy = -0.65 * sc;
            b.y = clamp(b.y + b.vy, ry + wallPad, H - ry - wallPad);
          }
        } else {
          // Clear open water! Advance cleanly
          b.x = candX;
          b.y = candY;
        }

        if (b.x <= rx + wallPad) {
          b.vx = Math.abs(b.vx) * 0.3;
        } else if (b.x >= W - rx - wallPad) {
          b.vx = -Math.abs(b.vx) * 0.3;
        }
        if (b.y <= ry + wallPad) {
          b.vy = Math.abs(b.vy) * 0.2;
        } else if (b.y >= H - ry - wallPad) {
          b.vy = -Math.abs(b.vy) * 0.2;
        }

        const baseSq = b.baseSquash || 1.04;
        const targetSquash = baseSq + clamp(b.sandLoad * 0.14 + Math.abs(b.vy) / (sc * 18), 0, 0.22);
        b.squash = b.squash * 0.85 + targetSquash * 0.15;
      }
    }

    _rasterizeBubbles() {
      const W = this.W;
      const H = this.H;
      const mask = this.bubbleMask;
      mask.fill(0);

      for (let i = 0; i < this.bubbles.length; i++) {
        const b = this.bubbles[i];
        const rx = b.r * b.squash;
        const ry = (b.r * 0.88) / Math.sqrt(Math.max(1, b.squash / (b.baseSquash || 1.04)));
        const invRx2 = 1 / (rx * rx);
        const invRy2 = 1 / (ry * ry);

        const x0 = Math.max(0, Math.floor(b.x - rx));
        const x1 = Math.min(W - 1, Math.ceil(b.x + rx));
        const y0 = Math.max(0, Math.floor(b.y - ry));
        const y1 = Math.min(H - 1, Math.ceil(b.y + ry));
        const id = i + 1;

        for (let y = y0; y <= y1; y++) {
          const dy = y - b.y;
          const dy2 = dy * dy * invRy2;
          if (dy2 > 1) continue;
          const row = y * W;
          for (let x = x0; x <= x1; x++) {
            const dx = x - b.x;
            if (dx * dx * invRx2 + dy2 <= 1.0) {
              mask[row + x] = id;
            }
          }
        }
      }
    }

    /**
     * Evict only grains overlapping bubble cells by scanning each bubble's small bounding box
     * (O(bubbleArea) instead of O(240,000 grains)! ~20× faster at 1080×720!)
     */
    _evictSandFromBubbles() {
      const W = this.W;
      const H = this.H;
      const sc = this.resScale;
      const occ = this.occ;
      const mask = this.bubbleMask;
      const bubbles = this.bubbles;
      const maxSearch = Math.round(16 * sc);

      for (let bIdx = 0; bIdx < bubbles.length; bIdx++) {
        const b = bubbles[bIdx];
        const rx = b.r * b.squash;
        const ry = b.r * 0.92;
        const x0 = Math.max(0, Math.floor(b.x - rx));
        const x1 = Math.min(W - 1, Math.ceil(b.x + rx));
        const y0 = Math.max(0, Math.floor(b.y - ry));
        const y1 = Math.min(H - 1, Math.ceil(b.y + ry));
        const bId = bIdx + 1;

        for (let y = y0; y <= y1; y++) {
          const row = y * W;
          for (let x = x0; x <= x1; x++) {
            const idx = row + x;
            if (mask[idx] !== bId) continue;
            const gVal = occ[idx];
            if (gVal === 0) continue;

            const i = gVal - 1;
            const dx = x - b.x;
            const dy = y - b.y;
            const len = Math.hypot(dx, dy) || 1;
            const nx = dx / len;
            const ny = dy / len;

            let placed = false;
            for (let dist = 1; dist <= maxSearch && !placed; dist++) {
              for (let a = 0; a < 5; a++) {
                const angleOffset = a === 0 ? 0 : a === 1 ? 0.48 : a === 2 ? -0.48 : a === 3 ? 0.96 : -0.96;
                const c = Math.cos(angleOffset);
                const s = Math.sin(angleOffset);
                const rrx = nx * c - ny * s;
                const rry = nx * s + ny * c;
                const tx = clamp(Math.round(x + rrx * dist), 0, W - 1);
                const ty = clamp(Math.round(y + rry * dist), 0, H - 1);
                const tidx = ty * W + tx;
                if (occ[tidx] === 0 && mask[tidx] === 0) {
                  occ[idx] = 0;
                  occ[tidx] = i + 1;
                  this.gx[i] = tx;
                  this.gy[i] = ty;
                  this.px[i] = tx + 0.5;
                  this.py[i] = ty + 0.5;
                  this.vx[i] = rrx * 0.65 * sc;
                  this.vy[i] = rry * 0.65 * sc;
                  this.settled[i] = 0;
                  this._wakeCell(x, y, this.chunkActive);
                  this._wakeCell(tx, ty, this.chunkNext);
                  placed = true;
                  break;
                }
              }
            }
          }
        }
      }
    }

    /**
     * Chunk-sleeping bottom-to-top spatial sand solver with:
     *  - True gravity vs. buoyancy settling speed: F_net ∝ (ρ_sand - ρ_water) / ρ_sand
     *  - Per-grain rough-surface tumbling lift & variable broadside water drag (natural left-right flutter!)
     *  - Mohr-Coulomb wet-sand interlocking & horizontal crest shear
     */
    _stepSand(dt) {
      const W = this.W;
      const H = this.H;
      const sc = this.resScale;
      const occ = this.occ;
      const mask = this.bubbleMask;
      const gxArr = this.gx;
      const gyArr = this.gy;
      const pxArr = this.px;
      const pyArr = this.py;
      const vxArr = this.vx;
      const vyArr = this.vy;
      const effGravArr = this.effGravity;
      const angleArr = this.grainAngle;
      const roughArr = this.grainRoughness;
      const spinArr = this.grainSpin;
      const layerArr = this.layer;
      const settledArr = this.settled;
      const stepStamp = this.stepStamp;
      const inWaterArr = this.inWater;
      const bubbles = this.bubbles;
      const fluid = this.fluid;
      const fluidSpeedArr = fluid.speed;
      const fluidActive = fluid.maxSpeed > 0.30;
      const fCols = fluid.cols;
      const fRows = fluid.rows;
      const fScaleX = (fCols - 1) / W;
      const fScaleY = (fRows - 1) / H;
      const sample = this.fluidSample;

      const cCols = this.chunkCols;
      const cRows = this.chunkRows;
      const chunkActive = this.chunkActive;
      const chunkNext = this.chunkNext;

      const rawShakeAx = this.shakeAx;
      const rawShakeAy = this.shakeAy;
      const shakeAx = rawShakeAx * sc;
      const shakeAy = rawShakeAy * sc;
      const absShakeAx = Math.abs(rawShakeAx);
      const shakeMag = Math.hypot(rawShakeAx, rawShakeAy);

      const hasSurfaceShear = absShakeAx > 0.45 || rawShakeAy < -0.55;
      const hasBulkLiquefy = rawShakeAy < -0.95 || shakeMag > 2.35;

      const gravX = this.gravX;
      const gravY = this.gravY;
      const frame = this.frameCount;
      const flipDir = (frame & 1) === 0 ? 1 : -1;

      const invW = 1 / W;
      const invH = 1 / H;
      const maxRaySteps = Math.max(4, Math.ceil(4.2 * sc));
      const surfProbeDist = Math.max(2, Math.round(3 * sc));
      const surfProbeRowOffset = surfProbeDist * W;

      // Use ONE consistent horizontal scan direction per frame across ALL rows (never alternate
      // left/right between adjacent rows scanY & scanY+1, which shears even/odd rows into 1px horizontal slits!).
      // When shaking horizontally, scan opposite to inertia so the bed moves cohesively without tearing.
      const globalLeftToRight =
        absShakeAx > 0.25 ? rawShakeAx < 0 : (frame & 1) === 0;

      // Row-continuous bottom-to-top scan skipping sleeping horizontal chunks in O(1):
      // Sweeps each row continuously across the entire frame width -> zero vertical OR horizontal chunk seams!
      const cStart = globalLeftToRight ? 0 : cCols - 1;
      const cEnd = globalLeftToRight ? cCols : -1;
      const cStep = globalLeftToRight ? 1 : -1;
      const xStep = globalLeftToRight ? 1 : -1;

      for (let scanY = H - 1; scanY >= 0; scanY--) {
        const chunkRowOff = ((scanY / CHUNK_SIZE) | 0) * cCols;
        const rowOff = scanY * W;

        for (let chunkX = cStart; chunkX !== cEnd; chunkX += cStep) {
          if (chunkActive[chunkRowOff + chunkX] === 0) continue;

          const xMin = chunkX * CHUNK_SIZE;
          const xMax = xMin + CHUNK_SIZE - 1;
          const xStart = globalLeftToRight ? xMin : xMax;
          const xEnd = globalLeftToRight ? xMax + 1 : xMin - 1;

          for (let scanX = xStart; scanX !== xEnd; scanX += xStep) {
              const id = occ[rowOff + scanX];
              if (id === 0) continue;

              const i = id - 1;
              if (stepStamp[i] === frame) continue;
              stepStamp[i] = frame;

              let cx = scanX;
              let cy = scanY;
              const curIdx = rowOff + cx;

              // --- Mohr-Coulomb Interlocking for Settled Grains ---
              if (settledArr[i] === 1) {
                inWaterArr[i] = 0;

                let lostSupport = false;
                if (cy < H - 1) {
                  const belowIdx = curIdx + W;
                  if (occ[belowIdx] === 0 && mask[belowIdx] === 0) {
                    lostSupport = true;
                  } else {
                    // Any >=45° cliff or 1px needle is strictly unstable for spherical sand grains
                    // (real wet silica repose angle is ~30-36°, always < 45°!) -> ALWAYS roll immediately!
                    const leftBelowOpen =
                      cx > 0 && occ[belowIdx - 1] === 0 && mask[belowIdx - 1] === 0 && occ[curIdx - 1] === 0;
                    const rightBelowOpen =
                      cx < W - 1 && occ[belowIdx + 1] === 0 && mask[belowIdx + 1] === 0 && occ[curIdx + 1] === 0;
                    if (leftBelowOpen || rightBelowOpen) {
                      lostSupport = true;
                    }
                  }
                }

                if (lostSupport) {
                  settledArr[i] = 0;
                } else {
                  const exposedTop = cy === 0 || occ[curIdx - W] === 0;
                  const nearSurface =
                    exposedTop ||
                    (cy >= surfProbeDist && occ[curIdx - surfProbeRowOffset] === 0) ||
                    (cx >= surfProbeDist && occ[curIdx - surfProbeDist] === 0) ||
                    (cx < W - surfProbeDist && occ[curIdx + surfProbeDist] === 0);

                  if (hasBulkLiquefy) {
                    const depthDamp = nearSurface ? 1.0 : 0.62;
                    const jitter = 0.76 + (((i * 2654435761) >>> 24) / 255) * 0.48;
                    settledArr[i] = 0;
                    vxArr[i] = shakeAx * 0.56 * depthDamp * jitter + (Math.random() - 0.5) * shakeMag * 0.22 * sc;
                    const liftKick = rawShakeAy < 0 ? shakeAy * 0.58 : -absShakeAx * 0.14 * sc;
                    vyArr[i] = liftKick * depthDamp * jitter;
                  } else if (hasSurfaceShear && nearSurface) {
                    const shearBias = exposedTop ? 1.0 : 0.68;
                    const jitter = 0.8 + (((i * 1664525) >>> 24) / 255) * 0.4;
                    settledArr[i] = 0;
                    vxArr[i] = shakeAx * 0.68 * shearBias * jitter;
                    vyArr[i] = (rawShakeAy < 0 ? shakeAy * 0.52 : -absShakeAx * 0.16 * sc) * shearBias;
                  } else if (fluidActive) {
                    const fIdx = ((cy * fScaleY) | 0) * fCols + ((cx * fScaleX) | 0);
                    const localSpd = fluidSpeedArr[fIdx];
                    if (localSpd > 0.36 && (nearSurface || localSpd > 1.45)) {
                      fluid.sample(cx * invW, cy * invH, sample);
                      settledArr[i] = 0;
                      // Include organic turbulent boundary-layer eddy lift so horizontal water sweeps
                      // billow sand naturally instead of carving crisp horizontal laser slits!
                      const eddyLift = (Math.random() - 0.56) * localSpd * 0.26 * sc;
                      vxArr[i] = sample[0] * 0.56 * sc;
                      vyArr[i] = sample[1] * 0.56 * sc + eddyLift;
                    }
                  }

                  if (settledArr[i] === 1) continue;
                }
              }

              // --- Active / Falling / Fluttering / Swirling Sand Grain ---
              let fu = 0;
              let fv = 0;
              let fluidSpeed = 0;
              if (fluidActive) {
                fluid.sample(cx * invW, cy * invH, sample);
                fu = sample[0];
                fv = sample[1];
                fluidSpeed = Math.abs(fu) + Math.abs(fv);
              }

              const effG = effGravArr[i]; // (ρ_sand - ρ_water) / ρ_sand ∈ [0.25 .. 0.65]
              const rough = roughArr[i];
              const supportedBySand = cy >= H - 1 || (occ[curIdx + W] !== 0 && mask[curIdx + W] === 0);
              const openBelow = cy < H - 1 && occ[curIdx + W] === 0 && mask[curIdx + W] === 0;
              // Detect whether this grain is packed inside a dense draining column (Janssen silo friction!)
              const hasGrainDirectlyAbove = cy > 0 && occ[curIdx - W] !== 0;
              const packedAbove = cy > 1 && hasGrainDirectlyAbove && occ[curIdx - W * 2] !== 0;
              const freeInWater = !supportedBySand && openBelow && !hasGrainDirectlyAbove;
              inWaterArr[i] = freeInWater ? 1 : 0;

              // LOCKSTEP PACKED-COLUMN SETTLE (Eliminates upward-floating black micro-voids!):
              // When a grain inside a packed sand bank sees an empty cell open directly beneath it,
              // drop 1 cell immediately on the SAME frame instead of waiting 4-5 frames for vy to ramp
              // from 0 (which made the empty black cell visually "float upward" through bright sand!).
              if (
                openBelow &&
                hasGrainDirectlyAbove &&
                gravY > 0.5 &&
                shakeMag < 0.4 &&
                fluidSpeed < 0.65 &&
                Math.abs(vxArr[i]) < 0.35 * sc
              ) {
                const belowCell = curIdx + W;
                occ[curIdx] = 0;
                occ[belowCell] = i + 1;
                gxArr[i] = cx;
                gyArr[i] = cy + 1;
                pxArr[i] = cx + 0.5;
                pyArr[i] = cy + 1.5;
                vxArr[i] *= 0.6;
                vyArr[i] = Math.min(0.95, vyArr[i] + 0.12);
                inWaterArr[i] = 0;
                this._wakeCell(cx, cy, chunkNext);
                this._wakeCell(cx, cy + 1, chunkNext);
                continue;
              }

              // 1. Viscous water drag coupling toward local fluid velocity
              const dragCoeff = 0.12 + (0.72 - effG) * 0.24;
              let vx = vxArr[i] + (fu * 0.58 * sc - vxArr[i]) * dragCoeff;
              let vy = vyArr[i] + (fv * 0.58 * sc - vyArr[i]) * dragCoeff;

              // Add subtle boundary-layer vertical turbulence when strong horizontal water sweeps a dense bed
              if (fluidSpeed > 0.5 && (supportedBySand || packedAbove)) {
                vy += (Math.random() - 0.54) * Math.abs(fu) * 0.16 * sc;
              }

              // 2. Effective Gravity minus Buoyancy: F_net = (ρ_s - ρ_w) / ρ_s * g
              const gStep = 0.088 * effG * sc;
              vx += gravX * gStep;
              if (!supportedBySand || gravY < 0) {
                vy += gravY * gStep;
              } else if (vy > 0) {
                vy *= 0.4;
              }

              // 3. Rough-Surface Asymmetric Water Forces + Micro-Vortex Dispersion -> Silky Left-Right Fluttering!
              if (freeInWater) {
                const ang = angleArr[i] + spinArr[i] * dt + vx * 0.04;
                angleArr[i] = ang;

                const vSlip = Math.max(0.16 * sc, vy - fv * 0.45 * sc);
                const sin2A = Math.sin(ang * 2);
                const cosA = Math.cos(ang);

                // Asymmetric lateral hydrodynamic lift + subtle continuous micro-eddy drift
                const lateralLift = sin2A * vSlip * rough * 0.28;
                const microEddy = Math.sin(this.simTime * 3.4 + cy * 0.035 + (i & 31) * 0.2) * 0.018 * sc * rough;
                vx += lateralLift + microEddy;

                const broadsideDrag = 1 - cosA * cosA * rough * 0.05;
                vy *= broadsideDrag;
              }

              // 4. Frame Shake Inertia
              if (shakeMag > 0.04) {
                const scatter = 0.80 + (((i + frame) * 1664525) >>> 24) / 255 * 0.40;
                vx += shakeAx * 0.36 * scatter;
                if (!supportedBySand || rawShakeAy < 0) {
                  vy += shakeAy * 0.36 * scatter;
                }
              }

              // CRITICAL ANTI-SPIKE PHYSICS (Janssen Silo Inter-Grain Friction):
              // Inside a dense draining sand column (sand pressing tightly from above), vertical flow
              // cannot outrun 1px/frame lateral avalanche roll -> completely eliminates vertical comb-teeth!
              if (packedAbove && shakeMag < 0.4 && fluidSpeed < 0.8 && vy > 0.98) {
                vy = 0.98;
              }

              // Buoyancy-limited terminal settling velocity
              const terminalVy = (0.18 + effG * 1.12) * sc;
              const maxSpeed = shakeMag > 0.4 || fluidSpeed > 1.0 ? 4.2 * sc : terminalVy;
              const speedSq = vx * vx + vy * vy;
              if (speedSq > maxSpeed * maxSpeed) {
                const s = maxSpeed / Math.sqrt(speedSq);
                vx *= s;
                vy *= s;
              }

              let npx = clamp(pxArr[i] + vx, 0.01, W - 0.01);
              let npy = clamp(pyArr[i] + vy, 0.01, H - 0.01);
              let tx = npx | 0;
              let ty = npy | 0;

              if (tx === cx && ty === cy) {
                // CRITICAL: Even when supported directly below (so vy ≈ 0), gravity still rolls an
                // irregular sphere sideways off any 45° cliff or 1px needle apex immediately!
                if (supportedBySand && cy < H - 1 && !hasSurfaceShear && !hasBulkLiquefy) {
                  const belowRow = (cy + 1) * W;
                  const rollBias = Math.sin(angleArr[i]) + vx * 0.6;
                  const d1 = rollBias >= 0 ? 1 : -1;
                  const d2 = -d1;
                  let rolled = false;
                  let rxTarget = cx;

                  const x1 = cx + d1;
                  if (x1 >= 0 && x1 < W && occ[belowRow + x1] === 0 && mask[belowRow + x1] === 0 && occ[rowOff + x1] === 0) {
                    rxTarget = x1;
                    rolled = true;
                  } else {
                    const x2 = cx + d2;
                    if (x2 >= 0 && x2 < W && occ[belowRow + x2] === 0 && mask[belowRow + x2] === 0 && occ[rowOff + x2] === 0) {
                      rxTarget = x2;
                      rolled = true;
                    }
                  }

                  // Smooth 2-cell rolling glide for rounder spheres on freshly exposed crests
                  if (!rolled && rough < 1.12) {
                    for (let sideTry = 0; sideTry < 2 && !rolled; sideTry++) {
                      const dir = sideTry === 0 ? d1 : d2;
                      const xFar = cx + dir * 2;
                      const xMid = cx + dir;
                      if (
                        xFar >= 0 &&
                        xFar < W &&
                        occ[belowRow + xFar] === 0 &&
                        mask[belowRow + xFar] === 0 &&
                        occ[rowOff + xMid] === 0 &&
                        occ[rowOff + xFar] === 0
                      ) {
                        rxTarget = xFar;
                        rolled = true;
                      }
                    }
                  }

                  if (rolled) {
                    const newCell = belowRow + rxTarget;
                    occ[curIdx] = 0;
                    occ[newCell] = i + 1;
                    gxArr[i] = rxTarget;
                    gyArr[i] = cy + 1;
                    pxArr[i] = rxTarget + 0.5;
                    pyArr[i] = cy + 1.5;
                    angleArr[i] += (rxTarget - cx) * 0.55;
                    vxArr[i] = (rxTarget - cx) * 0.14 * sc;
                    vyArr[i] = 0.22 * sc;
                    inWaterArr[i] = 0;
                    this._wakeCell(cx, cy, chunkNext);
                    this._wakeCell(rxTarget, cy + 1, chunkNext);
                    continue;
                  }
                }

                pxArr[i] = npx;
                pyArr[i] = npy;
                vxArr[i] = vx;
                vyArr[i] = vy;
                if (
                  supportedBySand &&
                  !hasSurfaceShear &&
                  !hasBulkLiquefy &&
                  fluidSpeed < 0.30 &&
                  speedSq < 0.008 * sc * sc
                ) {
                  vxArr[i] = 0;
                  vyArr[i] = 0;
                  settledArr[i] = 1;
                  inWaterArr[i] = 0;
                } else {
                  this._wakeCell(cx, cy, chunkNext);
                }
                continue;
              }

              const dxTotal = tx - cx;
              const dyTotal = ty - cy;
              const steps = Math.min(maxRaySteps, Math.max(Math.abs(dxTotal), Math.abs(dyTotal)));
              let moved = false;
              let blockedByBubble = 0;
              let blockedByGrain = 0;

              let curX = cx;
              let curY = cy;
              let curCell = curIdx;

              for (let s = 1; s <= steps; s++) {
                const candX = cx + Math.round((dxTotal * s) / steps);
                const candY = cy + Math.round((dyTotal * s) / steps);
                if (candX === curX && candY === curY) continue;
                const candCell = candY * W + candX;

                if (mask[candCell] !== 0) {
                  blockedByBubble = mask[candCell];
                  break;
                }
                if (occ[candCell] !== 0) {
                  blockedByGrain = occ[candCell];
                  break;
                }

                occ[curCell] = 0;
                occ[candCell] = i + 1;
                curX = candX;
                curY = candY;
                curCell = candCell;
                moved = true;
              }

              if (moved) {
                this._wakeCell(cx, cy, chunkNext);
                this._wakeCell(curX, curY, chunkNext);
              }

              if (moved && blockedByBubble === 0 && blockedByGrain === 0) {
                gxArr[i] = curX;
                gyArr[i] = curY;
                pxArr[i] = curX + (npx - tx);
                pyArr[i] = curY + (npy - ty);
                vxArr[i] = vx;
                vyArr[i] = vy;
                continue;
              }

              // --- Collision with a Micro-Bubble: funnel tangentially along pearl shelf into breach ---
              if (blockedByBubble !== 0) {
                inWaterArr[i] = 0;
                const b = bubbles[blockedByBubble - 1];
                const preferDir = curX < b.x ? -1 : curX > b.x ? 1 : flipDir > 0 ? 1 : -1;

                const trickleRoll = (i * 73856093 ^ frame * 19349663) & 255;
                if (trickleRoll < 126) {
                  let slid = false;
                  const tryOrder = [
                    [preferDir, 1],
                    [preferDir, 0],
                    [-preferDir, 1],
                  ];
                  for (let k = 0; k < tryOrder.length; k++) {
                    const sx = curX + tryOrder[k][0];
                    const sy = curY + tryOrder[k][1];
                    if (sx < 0 || sx >= W || sy < 0 || sy >= H) continue;
                    const sCell = sy * W + sx;
                    if (occ[sCell] === 0 && mask[sCell] === 0) {
                      occ[curCell] = 0;
                      occ[sCell] = i + 1;
                      curX = sx;
                      curY = sy;
                      curCell = sCell;
                      slid = true;
                      break;
                    }
                  }
                  if (slid) {
                    this._wakeCell(cx, cy, chunkNext);
                    this._wakeCell(curX, curY, chunkNext);
                  } else {
                    this._wakeCell(curX, curY, chunkNext);
                  }
                  vx = slid ? preferDir * 0.22 * sc : vx * 0.14;
                  vy = slid ? 0.14 * sc : 0;
                } else {
                  vx *= 0.18;
                  vy *= 0.1;
                  this._wakeCell(curX, curY, chunkNext);
                }

                gxArr[i] = curX;
                gyArr[i] = curY;
                pxArr[i] = curX + 0.5;
                pyArr[i] = curY + 0.5;
                vxArr[i] = vx;
                vyArr[i] = vy;
                continue;
              }

              // --- Collision with Another Sand Grain ---
              if (blockedByGrain !== 0) {
                const otherIdx = blockedByGrain - 1;

                // 1. Active-plume density sorting strictly in open water (NEVER inside packed sand beds,
                // which would push light gold/white grains upward through resting dark layers!)
                const layerDiff = layerArr[otherIdx] - layerArr[i];
                if (
                  layerDiff > 0 &&
                  !hasGrainDirectlyAbove &&
                  inWaterArr[otherIdx] === 1 &&
                  vy > 0.20 * sc
                ) {
                  const hash = (i * 19349663 ^ frame * 83492791) & 15;
                  if (hash < 10) {
                    const ox = gxArr[otherIdx];
                    const oy = gyArr[otherIdx];
                    const oCell = oy * W + ox;
                    occ[curCell] = otherIdx + 1;
                    occ[oCell] = i + 1;
                    gxArr[i] = ox;
                    gyArr[i] = oy;
                    pxArr[i] = ox + 0.5;
                    pyArr[i] = oy + 0.5;
                    gxArr[otherIdx] = curX;
                    gyArr[otherIdx] = curY;
                    pxArr[otherIdx] = curX + 0.5;
                    pyArr[otherIdx] = curY + 0.5;
                    vxArr[i] = vx * 0.65;
                    vyArr[i] = vy * 0.72;
                    this._wakeCell(ox, oy, chunkNext);
                    this._wakeCell(curX, curY, chunkNext);
                    continue;
                  }
                }

                // 2. Horizontal shear crest climb during lateral frame drag
                if (absShakeAx > 0.45 && Math.abs(vx) > 0.35 * sc && curY > 0) {
                  const sDir = vx > 0 ? 1 : -1;
                  const upX = curX + sDir;
                  if (upX >= 0 && upX < W) {
                    const upDiag = (curY - 1) * W + upX;
                    if (occ[upDiag] === 0 && mask[upDiag] === 0 && occ[(curY - 1) * W + curX] === 0) {
                      occ[curCell] = 0;
                      occ[upDiag] = i + 1;
                      gxArr[i] = upX;
                      gyArr[i] = curY - 1;
                      pxArr[i] = upX + 0.5;
                      pyArr[i] = curY - 0.5;
                      vxArr[i] = vx * 0.72;
                      vyArr[i] = Math.min(vy, -0.18 * sc);
                      this._wakeCell(curX, curY, chunkNext);
                      this._wakeCell(upX, curY - 1, chunkNext);
                      continue;
                    }
                  }
                }

                // 3. Irregular-Sphere Rolling & Contact Packing (eliminates "one-by-one" vertical/staircase stacking!)
                // When an irregular sphere lands on another grain, its contact eccentricity (angleArr[i])
                // biases which side it rolls toward, and smoother spheres roll 2-3 cells further downslope
                // until wedging cleanly into a multi-point hollow!
                let slid = false;
                if (curY < H - 1 && vy >= -0.05 * sc) {
                  // Eccentric contact roll direction determined by each irregular sphere's orientation
                  const rollBias = Math.sin(angleArr[i]) + vx * 0.6;
                  const d1 = rollBias >= 0 ? 1 : -1;
                  const d2 = -d1;

                  // First try immediate spherical roll-off (1-step diagonal into open pocket)
                  const x1 = curX + d1;
                  if (x1 >= 0 && x1 < W) {
                    const c1 = (curY + 1) * W + x1;
                    if (occ[c1] === 0 && mask[c1] === 0 && occ[curY * W + x1] === 0) {
                      occ[curCell] = 0;
                      occ[c1] = i + 1;
                      curX = x1;
                      curY = curY + 1;
                      curCell = c1;
                      slid = true;
                    }
                  }
                  if (!slid) {
                    const x2 = curX + d2;
                    if (x2 >= 0 && x2 < W) {
                      const c2 = (curY + 1) * W + x2;
                      if (occ[c2] === 0 && mask[c2] === 0 && occ[curY * W + x2] === 0) {
                        occ[curCell] = 0;
                        occ[c2] = i + 1;
                        curX = x2;
                        curY = curY + 1;
                        curCell = c2;
                        slid = true;
                      }
                    }
                  }

                  // Irregular-sphere multi-cell rolling momentum (2-cell and 3-cell shallow slope pockets):
                  // Prevents vertical pillar stacking and creates smooth organic curved sphere-packed dunes!
                  if (!slid && !hasSurfaceShear) {
                    // Rounder spheres (lower roughness) roll farther; rougher spheres wedge slightly steeper
                    const maxRollDist = rough < 0.92 ? 3 : rough < 1.18 ? 2 : 1;
                    for (let rDist = 2; rDist <= maxRollDist && !slid; rDist++) {
                      // Try biased direction first, then opposite side
                      for (let sideTry = 0; sideTry < 2 && !slid; sideTry++) {
                        const dir = sideTry === 0 ? d1 : d2;
                        const xTarget = curX + dir * rDist;
                        if (xTarget < 0 || xTarget >= W) continue;
                        const cTarget = (curY + 1) * W + xTarget;
                        if (occ[cTarget] !== 0 || mask[cTarget] !== 0) continue;

                        // Ensure clear rolling path along top of slope
                        let pathClear = true;
                        for (let stepK = 1; stepK <= rDist; stepK++) {
                          if (occ[curY * W + (curX + dir * stepK)] !== 0) {
                            pathClear = false;
                            break;
                          }
                        }
                        if (pathClear) {
                          occ[curCell] = 0;
                          occ[cTarget] = i + 1;
                          curX = xTarget;
                          curY = curY + 1;
                          curCell = cTarget;
                          slid = true;
                        }
                      }
                    }
                  }
                }

                if (slid) {
                  gxArr[i] = curX;
                  gyArr[i] = curY;
                  pxArr[i] = curX + 0.5;
                  pyArr[i] = curY + 0.5;
                  // Rotate irregular sphere as it rolls down the slope
                  angleArr[i] += (curX - cx) * 0.55;
                  vxArr[i] = vx * 0.45 + (curX - cx) * 0.12 * sc;
                  vyArr[i] = Math.min(vy * 0.5, 0.35 * sc);
                  inWaterArr[i] = 0;
                  this._wakeCell(cx, cy, chunkNext);
                  this._wakeCell(curX, curY, chunkNext);
                  continue;
                }

                gxArr[i] = curX;
                gyArr[i] = curY;
                pxArr[i] = curX + 0.5;
                pyArr[i] = curY + 0.5;
                inWaterArr[i] = 0;

                if (!hasSurfaceShear && !hasBulkLiquefy && fluidSpeed < 0.32) {
                  vxArr[i] = 0;
                  vyArr[i] = 0;
                  if (curY >= H - 1 || (occ[curCell + W] !== 0 && mask[curCell + W] === 0)) {
                    settledArr[i] = 1;
                  } else {
                    this._wakeCell(curX, curY, chunkNext);
                  }
                } else {
                  vxArr[i] = vx * 0.35 + fu * 0.25 * sc;
                  vyArr[i] = Math.min(vy * 0.2 + fv * 0.25 * sc, 0);
                  this._wakeCell(curX, curY, chunkNext);
                }
                continue;
              }

              gxArr[i] = curX;
              gyArr[i] = curY;
              pxArr[i] = curX + 0.5;
              pyArr[i] = curY + 0.5;
              inWaterArr[i] = 0;
              if (curY >= H - 1 && !hasSurfaceShear && !hasBulkLiquefy && fluidSpeed < 0.32) {
                vxArr[i] = 0;
                vyArr[i] = 0;
                settledArr[i] = 1;
              } else {
                vxArr[i] = vx * 0.45;
                vyArr[i] = Math.min(vy * 0.25, 0);
                this._wakeCell(curX, curY, chunkNext);
              }
            }
          }
        }

      // Swap active chunk buffers for next frame
      this.chunkActive = chunkNext;
      this.chunkNext = chunkActive;
      this.chunkNext.fill(0);
    }
  }

  SandArt.SandSimulation = SandSimulation;
})(window);
