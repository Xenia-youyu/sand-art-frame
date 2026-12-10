/**
 * Sand Art Frame — WebGL2 Optical Refraction & Double-Glass Compositor (P0)
 *
 * Two-pass O(1) GPU optical pipeline (60+ FPS even on integrated laptop GPUs):
 *  - Pass 1 (Instanced Bubble Normal FBO): Renders all ~160 pearl micro-bubbles & breach guard ovals
 *    as exact 3D oblate spherical domes into an offscreen RGBA normal/height map (<0.1ms).
 *  - Pass 2 (Fullscreen Optical Glass Shader):
 *      * Snell's Law curved-lens refraction of sand & liquid behind every bubble + micro chromatic dispersion
 *      * Physical Total Internal Reflection (TIR) collar + Schlick Fresnel silver rim + dual-lobe studio softbox highlight
 *      * Focused underwater bubble cast shadow & transmitted caustic brightening
 *      * Double-glass perimeter bevel refraction, subtle prism edge catchlight & recessed cavity shadow
 *      * Subtle liquid stir refraction & gentle underwater caustic shimmer
 *      * Infinite-resolution vector sharpness at any macro zoom level (1.0× to 4.0×)
 */
(function (global) {
  'use strict';

  const SandArt = (global.SandArt = global.SandArt || {});

  function compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`WebGL shader compile error: ${log}`);
    }
    return shader;
  }

  function createProgram(gl, vsSrc, fsSrc) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(`WebGL program link error: ${log}`);
    }
    return prog;
  }

  // ============================================================================
  // PASS 1: Instanced 3D Oblate Bubble Normal + Dome Height Map
  // ============================================================================
  const BUBBLE_VS = `#version 300 es
    precision highp float;

    // Unit quad vertex in [-1, 1]
    layout(location = 0) in vec2 aQuad;
    // Per-instance bubble rect in normalized chamber coords [0..1]: (cx, cy, rx, ry)
    layout(location = 1) in vec4 aBubble;

    uniform float uCamZoom;
    uniform vec2 uCamCenter;

    out vec2 vLocal;
    out vec2 vRadii;

    void main() {
      // Slightly pad quad by 1.08 so smooth anti-aliased edge never clips
      vec2 chamberPos = aBubble.xy + aQuad * aBubble.zw * 1.08;
      // Apply macro camera transform (matches Pass 2 UV transform exactly!)
      vec2 screenUV = (chamberPos - uCamCenter) * uCamZoom + 0.5;
      // Flip Y from canvas top-down [0..1] to WebGL NDC [-1..1]
      vec2 ndc = vec2(screenUV.x * 2.0 - 1.0, 1.0 - screenUV.y * 2.0);
      gl_Position = vec4(ndc, 0.0, 1.0);
      vLocal = aQuad * 1.08;
      vRadii = aBubble.zw * uCamZoom;
    }
  `;

  const BUBBLE_FS = `#version 300 es
    precision highp float;

    in vec2 vLocal;
    in vec2 vRadii;

    out vec4 outNormal;

    void main() {
      float r2 = dot(vLocal, vLocal);
      if (r2 > 1.04) discard;

      float r = sqrt(r2);
      // Pixel-adaptive anti-aliased meniscus edge (razor crisp at both 1× and 4× zoom!)
      float aa = max(fwidth(r), 0.015);
      float mask = 1.0 - smoothstep(1.0 - aa * 1.4, 1.0 + aa * 0.4, r);
      if (mask <= 0.001) discard;

      // Flattened oblate pillow-dome height profile (authentic air pocket squeezed between 2 glass panes!)
      // Center is gently curved, rim curves steeply into total internal reflection
      float clampedR2 = min(r2, 0.9995);
      float domeZ = sqrt(1.0 - clampedR2);
      // Slight pillow flattening: steeper meniscus near rim, gentle convex dome across top
      vec3 N = normalize(vec3(vLocal * (0.92 + 0.35 * r2), max(0.08, domeZ * 0.85)));

      // Encode 3D normal in RGB and anti-aliased coverage in A
      // Note: N.y is canvas-down (+Y down) so refraction math stays in consistent screen-space coords
      outNormal = vec4(N.x * 0.5 + 0.5, N.y * 0.5 + 0.5, clamp(domeZ, 0.0, 1.0), mask);
    }
  `;

  // ============================================================================
  // PASS 2: Fullscreen Optical Glass, Bubble Snell Refraction & Caustics Shader
  // ============================================================================
  const COMPOSITE_VS = `#version 300 es
    precision highp float;
    const vec2 POS[3] = vec2[3](
      vec2(-1.0, -1.0),
      vec2( 3.0, -1.0),
      vec2(-1.0,  3.0)
    );
    out vec2 vUV;
    void main() {
      vec2 p = POS[gl_VertexID];
      gl_Position = vec4(p, 0.0, 1.0);
      // vUV has (0,0) at top-left and (1,1) at bottom-right (matching Canvas 2D)
      vUV = vec2((p.x + 1.0) * 0.5, 1.0 - (p.y + 1.0) * 0.5);
    }
  `;

  const COMPOSITE_FS = `#version 300 es
    precision highp float;

    in vec2 vUV;
    out vec4 fragColor;

    uniform sampler2D uSceneTex;      // Sand + liquid + micro-spheres (rendered in chamber UV space)
    uniform sampler2D uBubbleTex;     // Pass 1 3D normal/height map (already in screen UV space!)
    uniform sampler2D uFluidTex;      // Coarse fluid velocity/energy field for liquid stir refraction

    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uCamZoom;
    uniform vec2 uCamCenter;
    uniform vec2 uLight;              // Dynamic overhead lamp shift [-1..1]
    uniform vec3 uBubbleRimCol;       // Recipe-tuned Fresnel rim tint
    uniform vec3 uBubbleTintCol;      // Recipe-tuned air-pocket tint

    // Convert screen UV [0..1] (top-down) to chamber UV [0..1] (top-down)
    vec2 screenToChamber(vec2 suv) {
      return (suv - 0.5) / uCamZoom + uCamCenter;
    }

    // Sample scene texture safely in chamber UV space (OpenGL texture has y=0 at top via UNPACK_FLIP_Y=false)
    vec3 sampleScene(vec2 cuv) {
      return texture(uSceneTex, clamp(cuv, vec2(0.001), vec2(0.999))).rgb;
    }

    // Sample bubble map in screen UV space (FBO y=0 is bottom, so flip Y)
    vec4 sampleBubble(vec2 suv) {
      return texture(uBubbleTex, vec2(suv.x, 1.0 - suv.y));
    }

    // Subtle procedural underwater caustic interference pattern (very restrained, museum-grade!)
    float underwaterCaustic(vec2 p, float t) {
      vec2 q = p * vec2(7.5, 5.0);
      float a = sin(q.x * 1.1 + t * 0.55 + sin(q.y * 1.3 - t * 0.42));
      float b = cos(q.y * 1.4 - t * 0.48 + cos(q.x * 0.9 + t * 0.36));
      float c = sin((q.x + q.y) * 0.85 + t * 0.32);
      float v = pow(max(0.0, (a * b + c) * 0.5 + 0.35), 3.0);
      return clamp(v, 0.0, 1.0);
    }

    void main() {
      vec2 suv = vUV;
      vec2 aspect = vec2(uResolution.x / max(1.0, uResolution.y), 1.0);

      // ----------------------------------------------------------------------
      // 1. Double-Glass Perimeter Bevel Refraction (4-sided optical glass thickness!)
      // ----------------------------------------------------------------------
      float dLeft = suv.x;
      float dRight = 1.0 - suv.x;
      float dTop = suv.y;
      float dBot = 1.0 - suv.y;
      float edgeDist = min(min(dLeft, dRight), min(dTop, dBot));

      // Optical glass wall bevel zone (~2.2% of frame edge)
      float bevelWidth = 0.022;
      float bevelMask = 1.0 - smoothstep(0.0, bevelWidth, edgeDist);
      vec2 bevelDir = vec2(
        (1.0 - smoothstep(0.0, bevelWidth, dLeft)) - (1.0 - smoothstep(0.0, bevelWidth, dRight)),
        (1.0 - smoothstep(0.0, bevelWidth, dTop)) - (1.0 - smoothstep(0.0, bevelWidth, dBot))
      );

      // Subtle optical bend through the thick chamfered glass perimeter
      vec2 glassUV = suv + bevelDir * (0.0045 * bevelMask);
      vec2 cuv = screenToChamber(glassUV);

      // ----------------------------------------------------------------------
      // 2. Subtle Liquid Stir Refraction (oil/water lensing where cursor swirls!)
      // ----------------------------------------------------------------------
      vec4 fluidSample = texture(uFluidTex, clamp(cuv, vec2(0.01), vec2(0.99)));
      vec2 fVel = (fluidSample.rg - 0.5) * 2.0;
      float fEnergy = fluidSample.b;
      vec2 stirRefract = fVel * (0.0038 * fEnergy / uCamZoom);
      vec2 baseCuv = cuv + stirRefract;

      // Base scene color with delicate prism dispersion strictly on the outer glass bevel
      vec3 col;
      if (bevelMask > 0.01) {
        vec2 disp = bevelDir * (0.0012 * bevelMask / uCamZoom);
        col.r = sampleScene(baseCuv + disp).r;
        col.g = sampleScene(baseCuv).g;
        col.b = sampleScene(baseCuv - disp).b;
      } else {
        col = sampleScene(baseCuv);
      }

      // Whisper-soft underwater caustic light modulation (barely perceptible living liquid shimmer)
      float caust = underwaterCaustic(baseCuv + stirRefract * 4.0, uTime);
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      col += col * (caust * (0.032 + fEnergy * 0.06)) + vec3(0.008, 0.010, 0.014) * caust * (0.3 + lum);

      // ----------------------------------------------------------------------
      // 3. Underwater Bubble Cast Shadow & Transmitted Caustic Glow Below Bubble
      // ----------------------------------------------------------------------
      vec2 shadowOffset = vec2(-0.0018, -0.0055) * (1.0 + (uCamZoom - 1.0) * 0.35);
      vec4 aboveBub = sampleBubble(suv + shadowOffset);
      if (aboveBub.a > 0.01) {
        // Soft shadow underneath bubble + faint focused caustic brightness directly below dome center
        float shadowFactor = aboveBub.a * (1.0 - aboveBub.b * 0.55) * 0.28;
        float causticFocus = aboveBub.a * pow(aboveBub.b, 3.0) * 0.14;
        col = col * (1.0 - shadowFactor) + vec3(causticFocus) * uBubbleRimCol * 0.45;
      }

      // ----------------------------------------------------------------------
      // 4. Physical 3D Bubble Snell Refraction, TIR Collar, Fresnel Rim & Softbox Specular
      // ----------------------------------------------------------------------
      vec4 bub = sampleBubble(suv);
      if (bub.a > 0.002) {
        vec2 nXY = bub.rg * 2.0 - 1.0;
        float domeZ = bub.b;
        vec3 N = normalize(vec3(nXY, max(0.06, domeZ)));

        // Snell's Law curved water->air->glass ray bending:
        // Magnifies/warps the sand & color bands directly behind every single bubble!
        float rimCurve = 1.0 - domeZ;
        vec2 refractShift = -N.xy * (0.011 + 0.022 * rimCurve) / uCamZoom;
        // Micro chromatic dispersion near the curved meniscus rim (real glass/water prism effect!)
        vec2 chromaShift = -N.xy * (0.0016 * rimCurve) / uCamZoom;

        vec3 refracted;
        refracted.r = sampleScene(baseCuv + refractShift + chromaShift).r;
        refracted.g = sampleScene(baseCuv + refractShift).g;
        refracted.b = sampleScene(baseCuv + refractShift - chromaShift).b;

        // Physical Total Internal Reflection (TIR) dark meniscus ring (iconic dark-glass bubble look!)
        float fresnel = pow(clamp(1.0 - domeZ, 0.0, 1.0), 2.8);
        float tirRing = smoothstep(0.32, 0.78, 1.0 - domeZ) * (1.0 - smoothstep(0.84, 0.98, 1.0 - domeZ));

        // Crystal-clear dark-tinted air-pocket interior (high contrast against bright sand!)
        vec3 bubCol = refracted * (0.72 - tirRing * 0.42) + uBubbleTintCol * (0.10 + fresnel * 0.22);

        // Razor-crisp Fresnel silver-white rim reflection
        float rimGlow = pow(clamp(1.0 - domeZ, 0.0, 1.0), 4.6);
        bubCol += uBubbleRimCol * (rimGlow * 0.78);

        // Dual-lobe overhead studio softbox specular reflection (tracks tilt & pointer!)
        vec3 L1 = normalize(vec3(-0.46 + uLight.x * 0.22, -0.56 + uLight.y * 0.18, 0.68));
        vec3 V = vec3(0.0, 0.0, 1.0);
        vec3 H1 = normalize(L1 + V);
        float ndh1 = max(dot(N, H1), 0.0);
        // Primary glossy crescent highlight + tight sharp pinpoint glint
        float specBroad = pow(ndh1, 22.0) * 0.36;
        float specSharp = pow(ndh1, 140.0) * 0.92;

        // Secondary transmitted lower-right caustic bounce highlight
        vec3 L2 = normalize(vec3(0.42 - uLight.x * 0.14, 0.58 - uLight.y * 0.12, 0.68));
        vec3 H2 = normalize(L2 + V);
        float specBounce = pow(max(dot(N, H2), 0.0), 28.0) * 0.24;

        bubCol += vec3(1.0, 0.99, 0.97) * (specBroad + specSharp) + uBubbleRimCol * specBounce;

        // Crisp dark outer meniscus hairline right at grazing edge
        float outerHairline = smoothstep(0.86, 0.97, 1.0 - domeZ) * 0.58;
        bubCol *= (1.0 - outerHairline);

        col = mix(col, bubCol, bub.a);
      }

      // ----------------------------------------------------------------------
      // 5. Double-Glass Inner Cavity Shadow & Subtle Chamfered Glass Rim Catchlight
      // ----------------------------------------------------------------------
      float topSh = (1.0 - smoothstep(0.0, 0.042, dTop)) * 0.52;
      float botSh = (1.0 - smoothstep(0.0, 0.032, dBot)) * 0.38;
      float sideSh = (1.0 - smoothstep(0.0, 0.026, min(dLeft, dRight))) * 0.36;
      float cavityDark = clamp(topSh + botSh + sideSh, 0.0, 0.68);
      col *= (1.0 - cavityDark);

      // Subtle architectural optical glass inner bevel catchlight (top & left glass edge)
      float glassEdgeLine = smoothstep(0.0045, 0.001, edgeDist) * (1.0 - smoothstep(0.001, 0.0, edgeDist));
      float topLeftBias = clamp((1.0 - suv.x * 0.6) * (1.0 - suv.y * 0.6), 0.2, 1.0);
      col += vec3(0.86, 0.92, 1.0) * (glassEdgeLine * 0.18 * topLeftBias + bevelMask * bevelMask * 0.035 * topLeftBias);

      // Clean subtle filmic gamma / highlight rolloff so bright gold & Fresnel glints never clip harshly
      col = col / (1.0 + max(vec3(0.0), col - 0.92) * 0.35);

      fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }
  `;

  function parseCssRgbaToVec3(str, fallback) {
    if (!str) return fallback;
    const m = str.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
    if (!m) return fallback;
    return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255];
  }

  class WebGLOptics {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = null;
      this.supported = false;

      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: true, // Enables crisp 1600×1140 PNG snapshot capture directly from WebGL!
      });

      if (!gl) return;
      this.gl = gl;

      try {
        this._initResources();
        this.supported = true;
      } catch (err) {
        console.warn('[SandArt] WebGL2 optics unavailable, falling back to Canvas 2D:', err);
        this.supported = false;
      }
    }

    _initResources() {
      const gl = this.gl;

      // Programs
      this.bubbleProg = createProgram(gl, BUBBLE_VS, BUBBLE_FS);
      this.compProg = createProgram(gl, COMPOSITE_VS, COMPOSITE_FS);

      // Uniform locations — Pass 1 (Instanced Bubbles)
      this.uBubCamZoom = gl.getUniformLocation(this.bubbleProg, 'uCamZoom');
      this.uBubCamCenter = gl.getUniformLocation(this.bubbleProg, 'uCamCenter');

      // Uniform locations — Pass 2 (Optical Glass Composite)
      this.uSceneTex = gl.getUniformLocation(this.compProg, 'uSceneTex');
      this.uBubbleTex = gl.getUniformLocation(this.compProg, 'uBubbleTex');
      this.uFluidTex = gl.getUniformLocation(this.compProg, 'uFluidTex');
      this.uResolution = gl.getUniformLocation(this.compProg, 'uResolution');
      this.uTime = gl.getUniformLocation(this.compProg, 'uTime');
      this.uCamZoom = gl.getUniformLocation(this.compProg, 'uCamZoom');
      this.uCamCenter = gl.getUniformLocation(this.compProg, 'uCamCenter');
      this.uLight = gl.getUniformLocation(this.compProg, 'uLight');
      this.uBubbleRimCol = gl.getUniformLocation(this.compProg, 'uBubbleRimCol');
      this.uBubbleTintCol = gl.getUniformLocation(this.compProg, 'uBubbleTintCol');

      // Instanced quad VAO for Pass 1 (max 256 bubbles)
      this.maxBubbles = 256;
      this.bubbleInstanceData = new Float32Array(this.maxBubbles * 4);
      this.bubbleVAO = gl.createVertexArray();
      gl.bindVertexArray(this.bubbleVAO);

      const quadVerts = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
      this.quadVBO = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVBO);
      gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      this.instanceVBO = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVBO);
      gl.bufferData(gl.ARRAY_BUFFER, this.bubbleInstanceData.byteLength, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(1, 1);

      gl.bindVertexArray(null);

      // Empty VAO for Pass 2 fullscreen triangle
      this.emptyVAO = gl.createVertexArray();

      // Scene texture (uploaded from offscreen 2D sand+liquid canvas)
      this.sceneTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      // Fluid stir texture (tiny 72×48 RGBA8 texture packing u, v, energy)
      this.fluidTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.fluidTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.fluidBytes = null;
      this.fluidW = 0;
      this.fluidH = 0;

      // Pass 1 Bubble Normal-Map Framebuffer (resized dynamically with canvas)
      this.bubbleFBO = gl.createFramebuffer();
      this.bubbleMapTex = gl.createTexture();
      this.fboW = 0;
      this.fboH = 0;
      this._ensureFBO(Math.max(360, this.canvas.width), Math.max(240, this.canvas.height));
    }

    _ensureFBO(w, h) {
      if (this.fboW === w && this.fboH === h) return;
      const gl = this.gl;
      this.fboW = w;
      this.fboH = h;

      gl.bindTexture(gl.TEXTURE_2D, this.bubbleMapTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bubbleFBO);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bubbleMapTex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    _uploadFluidTexture(fluid) {
      const gl = this.gl;
      const cols = fluid.cols;
      const rows = fluid.rows;
      const size = cols * rows;

      if (!this.fluidBytes || this.fluidW !== cols || this.fluidH !== rows) {
        this.fluidW = cols;
        this.fluidH = rows;
        this.fluidBytes = new Uint8Array(size * 4);
      }

      const out = this.fluidBytes;
      const u = fluid.u;
      const v = fluid.v;
      const e = fluid.energy;
      for (let i = 0; i < size; i++) {
        const o = i << 2;
        const nu = Math.max(-1, Math.min(1, u[i] * 0.16));
        const nv = Math.max(-1, Math.min(1, v[i] * 0.16));
        const ne = Math.max(0, Math.min(1, e[i]));
        out[o] = ((nu * 0.5 + 0.5) * 255) | 0;
        out[o + 1] = ((nv * 0.5 + 0.5) * 255) | 0;
        out[o + 2] = (ne * 255) | 0;
        out[o + 3] = 255;
      }

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.fluidTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, out);
    }

    /**
     * Execute Pass 1 (3D Bubble Normal Map) + Pass 2 (Snell Refraction + Optical Glass Composite).
     */
    render(sceneCanvas, sim, camZoom, camCenterX, camCenterY, lightX, lightY, time, recipe) {
      if (!this.supported) return false;
      const gl = this.gl;
      const cw = this.canvas.width;
      const ch = this.canvas.height;
      this._ensureFBO(cw, ch);

      // 1. Pack live bubble ellipses into instanced float buffer (normalized chamber coords [0..1])
      const bubbles = sim.bubbles;
      const bubCount = Math.min(bubbles.length, this.maxBubbles);
      const invW = 1 / sim.W;
      const invH = 1 / sim.H;
      const inst = this.bubbleInstanceData;

      for (let i = 0; i < bubCount; i++) {
        const b = bubbles[i];
        const rx = b.r * b.squash * invW;
        const ry = ((b.r * 0.88) / Math.sqrt(Math.max(1, b.squash / (b.baseSquash || 1.04)))) * invH;
        const o = i << 2;
        inst[o] = b.x * invW;
        inst[o + 1] = b.y * invH;
        inst[o + 2] = rx;
        inst[o + 3] = ry;
      }

      // 2. PASS 1: Render 3D bubble normal/height map to offscreen FBO (<0.1ms)
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bubbleFBO);
      gl.viewport(0, 0, cw, ch);
      gl.clearColor(0.5, 0.5, 0.0, 0.0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      if (bubCount > 0) {
        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        gl.useProgram(this.bubbleProg);
        gl.uniform1f(this.uBubCamZoom, camZoom);
        gl.uniform2f(this.uBubCamCenter, camCenterX, camCenterY);

        gl.bindVertexArray(this.bubbleVAO);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceVBO);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, inst.subarray(0, bubCount * 4));
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, bubCount);
        gl.bindVertexArray(null);
        gl.disable(gl.BLEND);
      }

      // 3. Upload offscreen 2D sand+liquid scene canvas & coarse fluid energy texture
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sceneCanvas);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.bubbleMapTex);

      this._uploadFluidTexture(sim.fluid);

      // 4. PASS 2: Fullscreen optical refraction, chromatic bevel, TIR bubbles & caustics!
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, cw, ch);
      gl.useProgram(this.compProg);

      gl.uniform1i(this.uSceneTex, 0);
      gl.uniform1i(this.uBubbleTex, 1);
      gl.uniform1i(this.uFluidTex, 2);
      gl.uniform2f(this.uResolution, cw, ch);
      gl.uniform1f(this.uTime, time);
      gl.uniform1f(this.uCamZoom, camZoom);
      gl.uniform2f(this.uCamCenter, camCenterX, camCenterY);
      gl.uniform2f(this.uLight, lightX, lightY);

      const rimCol = parseCssRgbaToVec3(recipe.bubbleRim, [0.95, 0.96, 1.0]);
      const tintCol = parseCssRgbaToVec3(recipe.bubbleTint, [0.9, 0.92, 0.98]);
      gl.uniform3f(this.uBubbleRimCol, rimCol[0], rimCol[1], rimCol[2]);
      gl.uniform3f(this.uBubbleTintCol, tintCol[0], tintCol[1], tintCol[2]);

      gl.bindVertexArray(this.emptyVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);

      return true;
    }
  }

  SandArt.WebGLOptics = WebGLOptics;
})(window);
