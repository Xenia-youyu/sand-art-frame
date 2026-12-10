/**
 * Sand Art Frame — 2D Incompressible Eulerian Fluid Velocity Field
 *
 * Lightweight Jos Stam-style stable fluid velocity solver (no density field needed;
 * the sand grains & bubbles themselves are the visible tracers!).
 * Supports cursor vortex stirring (directional push + swirling curl) and inertial slosh.
 */
(function (global) {
  'use strict';

  const SandArt = (global.SandArt = global.SandArt || {});

  class FluidGrid {
    constructor(cols, rows) {
      this.cols = cols;
      this.rows = rows;
      this.size = cols * rows;

      this.u = new Float32Array(this.size);
      this.v = new Float32Array(this.size);
      this.uPrev = new Float32Array(this.size);
      this.vPrev = new Float32Array(this.size);
      this.div = new Float32Array(this.size);
      this.p = new Float32Array(this.size);
      // Visual swirl energy (used to render subtle liquid sheen ribbons where stirred)
      this.energy = new Float32Array(this.size);
      // Per-cell speed magnitude cache & global active flag for O(1) settled-grain fast path
      this.speed = new Float32Array(this.size);
      this.maxSpeed = 0;
    }

    clear() {
      this.u.fill(0);
      this.v.fill(0);
      this.uPrev.fill(0);
      this.vPrev.fill(0);
      this.energy.fill(0);
      this.speed.fill(0);
      this.maxSpeed = 0;
    }

    /**
     * Rotate velocity field 180 degrees in-place for seamless frame flip.
     */
    rotate180() {
      const n = this.size;
      const half = n >> 1;
      for (let i = 0; i < half; i++) {
        const j = n - 1 - i;
        const tu = this.u[i];
        this.u[i] = -this.u[j];
        this.u[j] = -tu;

        const tv = this.v[i];
        this.v[i] = -this.v[j];
        this.v[j] = -tv;

        const te = this.energy[i];
        this.energy[i] = this.energy[j];
        this.energy[j] = te;
      }
    }

    /**
     * Inject a realistic cursor wake: forward momentum + counter-rotating vortex pair
     * on either side of the stroke, just like dragging a stylus through viscous liquid.
     *
     * @param {number} nx Normalized x [0..1]
     * @param {number} ny Normalized y [0..1]
     * @param {number} dx Normalized velocity x
     * @param {number} dy Normalized velocity y
     * @param {number} radiusCells Brush radius in fluid grid cells
     */
    addStirImpulse(nx, ny, dx, dy, radiusCells) {
      const speed = Math.hypot(dx, dy);
      if (speed < 1e-5) return;

      const cx = nx * (this.cols - 1);
      const cy = ny * (this.rows - 1);
      const r = radiusCells || 5.2;
      const r2 = r * r;

      // Clamp extreme pointer spikes while keeping brisk sweeps lively
      const clampedSpeed = Math.min(speed, 0.085);
      const scale = clampedSpeed / speed;
      const fx = dx * scale * 92;
      const fy = dy * scale * 92;

      // Unit direction of cursor motion for vortex curl calculation
      const ux = dx / speed;
      const uy = dy / speed;
      // Perpendicular vector
      const px = -uy;
      const py = ux;

      const minX = Math.max(1, Math.floor(cx - r));
      const maxX = Math.min(this.cols - 2, Math.ceil(cx + r));
      const minY = Math.max(1, Math.floor(cy - r));
      const maxY = Math.min(this.rows - 2, Math.ceil(cy + r));

      for (let y = minY; y <= maxY; y++) {
        const oy = y - cy;
        const rowOff = y * this.cols;
        for (let x = minX; x <= maxX; x++) {
          const ox = x - cx;
          const dist2 = ox * ox + oy * oy;
          if (dist2 >= r2) continue;

          const falloff = Math.exp(-dist2 / (r2 * 0.38));
          const idx = rowOff + x;

          // Side sign relative to stroke path creates natural trailing eddy curls
          const side = ox * px + oy * py;
          const along = ox * ux + oy * uy;
          const curlStrength = clampedSpeed * 42 * falloff;

          // Tangent swirl vector around the two flanking eddy centers
          const swirlX = -oy * (side >= 0 ? 1 : -1) * 0.24 + ux * Math.max(0, -along) * 0.12;
          const swirlY = ox * (side >= 0 ? 1 : -1) * 0.24 + uy * Math.max(0, -along) * 0.12;

          this.u[idx] += fx * falloff + swirlX * curlStrength;
          this.v[idx] += fy * falloff + swirlY * curlStrength;
          this.energy[idx] = Math.min(1, this.energy[idx] + falloff * clampedSpeed * 22);
        }
      }
    }

    /**
     * Inject broad sloshing shear when the entire frame is shaken.
     */
    addShakeSlosh(ax, ay) {
      const mag = Math.hypot(ax, ay);
      if (mag < 0.02) return;

      const cols = this.cols;
      const rows = this.rows;
      const invCols = 1 / cols;
      const invRows = 1 / rows;

      for (let y = 1; y < rows - 1; y++) {
        const ny = y * invRows - 0.5;
        const rowOff = y * cols;
        for (let x = 1; x < cols - 1; x++) {
          const nx = x * invCols - 0.5;
          const idx = rowOff + x;
          // Mild rotational slosh near walls + bulk inertial push
          const edgeCurl = (nx * nx + ny * ny) * 2.2;
          this.u[idx] += (ax * 0.42 - ny * ay * edgeCurl * 0.9);
          this.v[idx] += (ay * 0.42 + nx * ax * edgeCurl * 0.9);
        }
      }
    }

    /**
     * Advance fluid velocity field one frame: damping, vorticity confinement,
     * incompressible projection, semi-Lagrangian advection, and wall boundaries.
     */
    step(dt) {
      const cols = this.cols;
      const rows = this.rows;
      const u = this.u;
      const v = this.v;
      const uPrev = this.uPrev;
      const vPrev = this.vPrev;
      const energy = this.energy;

      // 1. Viscous oil/water damping + gentle swirl energy decay
      const damping = 0.962;
      const energyDecay = 0.935;
      for (let i = 0; i < this.size; i++) {
        u[i] *= damping;
        v[i] *= damping;
        energy[i] *= energyDecay;
      }

      // 2. Mild vorticity confinement so vortices stay crisp and curling instead of dying flat
      const curl = this.div; // reuse scratch buffer
      for (let y = 1; y < rows - 1; y++) {
        const row = y * cols;
        for (let x = 1; x < cols - 1; x++) {
          const idx = row + x;
          const dvdx = (v[idx + 1] - v[idx - 1]) * 0.5;
          const dudy = (u[idx + cols] - u[idx - cols]) * 0.5;
          curl[idx] = dvdx - dudy;
        }
      }

      const vortAmp = 0.16;
      for (let y = 2; y < rows - 2; y++) {
        const row = y * cols;
        for (let x = 2; x < cols - 2; x++) {
          const idx = row + x;
          const dwx = (Math.abs(curl[idx + 1]) - Math.abs(curl[idx - 1])) * 0.5;
          const dwy = (Math.abs(curl[idx + cols]) - Math.abs(curl[idx - cols])) * 0.5;
          const len = Math.hypot(dwx, dwy) + 1e-5;
          const nx = dwx / len;
          const ny = dwy / len;
          const w = curl[idx];
          u[idx] += ny * w * vortAmp;
          v[idx] -= nx * w * vortAmp;
        }
      }

      // 3. Enforce no-penetration glass walls & project divergence-free
      this._setBounds(u, v);
      this._project(u, v, 6);

      // 4. Semi-Lagrangian self-advection of velocity
      uPrev.set(u);
      vPrev.set(v);
      const advStep = dt * 16;

      for (let y = 1; y < rows - 1; y++) {
        const row = y * cols;
        for (let x = 1; x < cols - 1; x++) {
          const idx = row + x;
          let sx = x - advStep * uPrev[idx];
          let sy = y - advStep * vPrev[idx];

          if (sx < 0.5) sx = 0.5;
          else if (sx > cols - 1.5) sx = cols - 1.5;
          if (sy < 0.5) sy = 0.5;
          else if (sy > rows - 1.5) sy = rows - 1.5;

          const x0 = sx | 0;
          const y0 = sy | 0;
          const tx = sx - x0;
          const ty = sy - y0;
          const i00 = y0 * cols + x0;
          const i10 = i00 + 1;
          const i01 = i00 + cols;
          const i11 = i01 + 1;

          const omx = 1 - tx;
          const omy = 1 - ty;

          u[idx] =
            omx * (omy * uPrev[i00] + ty * uPrev[i01]) +
            tx * (omy * uPrev[i10] + ty * uPrev[i11]);
          v[idx] =
            omx * (omy * vPrev[i00] + ty * vPrev[i01]) +
            tx * (omy * vPrev[i10] + ty * vPrev[i11]);
        }
      }

      this._setBounds(u, v);
      this._project(u, v, 6);

      // Safety clamp & speed cache so 100k+ settled grains skip bilinear sampling in calm zones
      const speedArr = this.speed;
      let maxSpd = 0;
      for (let i = 0; i < this.size; i++) {
        let ui = u[i];
        let vi = v[i];
        if (ui > 18) ui = 18;
        else if (ui < -18) ui = -18;
        if (vi > 18) vi = 18;
        else if (vi < -18) vi = -18;
        u[i] = ui;
        v[i] = vi;
        const spd = Math.abs(ui) + Math.abs(vi);
        speedArr[i] = spd;
        if (spd > maxSpd) maxSpd = spd;
      }
      this.maxSpeed = maxSpd;
    }

    _project(u, v, iterations) {
      const cols = this.cols;
      const rows = this.rows;
      const div = this.div;
      const p = this.p;

      for (let y = 1; y < rows - 1; y++) {
        const row = y * cols;
        for (let x = 1; x < cols - 1; x++) {
          const idx = row + x;
          div[idx] = -0.5 * (u[idx + 1] - u[idx - 1] + v[idx + cols] - v[idx - cols]);
          p[idx] = 0;
        }
      }

      for (let iter = 0; iter < iterations; iter++) {
        for (let y = 1; y < rows - 1; y++) {
          const row = y * cols;
          for (let x = 1; x < cols - 1; x++) {
            const idx = row + x;
            p[idx] = (div[idx] + p[idx - 1] + p[idx + 1] + p[idx - cols] + p[idx + cols]) * 0.25;
          }
        }
      }

      for (let y = 1; y < rows - 1; y++) {
        const row = y * cols;
        for (let x = 1; x < cols - 1; x++) {
          const idx = row + x;
          u[idx] -= 0.5 * (p[idx + 1] - p[idx - 1]);
          v[idx] -= 0.5 * (p[idx + cols] - p[idx - cols]);
        }
      }
    }

    _setBounds(u, v) {
      const cols = this.cols;
      const rows = this.rows;

      for (let x = 0; x < cols; x++) {
        u[x] = u[cols + x] * 0.5;
        v[x] = 0;
        const bot = (rows - 1) * cols + x;
        u[bot] = u[bot - cols] * 0.5;
        v[bot] = 0;
      }
      for (let y = 0; y < rows; y++) {
        const left = y * cols;
        const right = left + cols - 1;
        u[left] = 0;
        v[left] = v[left + 1] * 0.5;
        u[right] = 0;
        v[right] = v[right - 1] * 0.5;
      }
    }

    /**
     * Bilinearly sample fluid velocity at normalized position (nx, ny) in [0..1].
     * Writes into `out` array `[ux, uy]` to avoid allocations.
     */
    sample(nx, ny, out) {
      let fx = nx * (this.cols - 1);
      let fy = ny * (this.rows - 1);
      if (fx < 0) fx = 0;
      else if (fx > this.cols - 1.001) fx = this.cols - 1.001;
      if (fy < 0) fy = 0;
      else if (fy > this.rows - 1.001) fy = this.rows - 1.001;

      const x0 = fx | 0;
      const y0 = fy | 0;
      const tx = fx - x0;
      const ty = fy - y0;
      const i00 = y0 * this.cols + x0;
      const i10 = i00 + 1;
      const i01 = i00 + this.cols;
      const i11 = i01 + 1;

      const omx = 1 - tx;
      const omy = 1 - ty;

      out[0] =
        omx * (omy * this.u[i00] + ty * this.u[i01]) +
        tx * (omy * this.u[i10] + ty * this.u[i11]);
      out[1] =
        omx * (omy * this.v[i00] + ty * this.v[i01]) +
        tx * (omy * this.v[i10] + ty * this.v[i11]);
    }
  }

  SandArt.FluidGrid = FluidGrid;
})(window);
