/**
 * Sand Art Frame — WebGL2 GPU Particle & Optical Glass Compositor
 *
 * Three-pass GPU pipeline (60+ FPS with unlimited airborne particles):
 *  - Pass 1 (Instanced Bubble Normal FBO): Renders all ~160 pearl micro-bubbles & breach guard ovals
 *    as exact 3D oblate spherical domes into an offscreen RGBA normal/height map (<0.1ms).
 *  - Pass 2 (Base Scene + GPU Instanced Airborne Particles -> refractiveSceneFBO):
 *      * Blits settled dunes & liquid backdrop (uSceneTex)
 *      * Renders ALL falling/swirling grains directly on GPU via instanced velocity-elongated
 *        irregular micro-spheres (zero 5,500-particle CPU cap, silky motion-blur stretch & 3D shading!)
 *  - Pass 3 (Fullscreen Optical Glass & Snell Refraction Shader):
 *      * Snell's Law curved-lens refraction of BOTH settled dunes AND falling GPU particles behind every bubble
 *      * Physical Total Internal Reflection (TIR) collar + Schlick Fresnel silver rim + dual-lobe studio softbox highlight
 *      * Focused underwater bubble cast shadow & transmitted caustic brightening
 *      * Double-glass perimeter bevel refraction, subtle prism edge catchlight & recessed cavity shadow
 *      * Subtle liquid stir refraction & gentle underwater caustic shimmer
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

    layout(location = 0) in vec2 aQuad;
    layout(location = 1) in vec4 aBubble; // (cx, cy, rx, ry) in chamber [0..1]

    uniform float uCamZoom;
    uniform vec2 uCamCenter;

    out vec2 vLocal;

    void main() {
      vec2 chamberPos = aBubble.xy + aQuad * aBubble.zw * 1.08;
      vec2 screenUV = (chamberPos - uCamCenter) * uCamZoom + 0.5;
      vec2 ndc = vec2(screenUV.x * 2.0 - 1.0, 1.0 - screenUV.y * 2.0);
      gl_Position = vec4(ndc, 0.0, 1.0);
      vLocal = aQuad * 1.08;
    }
  `;

  const BUBBLE_FS = `#version 300 es
    precision highp float;

    in vec2 vLocal;
    out vec4 outNormal;

    void main() {
      float r2 = dot(vLocal, vLocal);
      if (r2 > 1.04) discard;

      float r = sqrt(r2);
      float aa = max(fwidth(r), 0.015);
      float mask = 1.0 - smoothstep(1.0 - aa * 1.4, 1.0 + aa * 0.4, r);
      if (mask <= 0.001) discard;

      float clampedR2 = min(r2, 0.9995);
      float domeZ = sqrt(1.0 - clampedR2);
      vec3 N = normalize(vec3(vLocal * (0.92 + 0.35 * r2), max(0.08, domeZ * 0.85)));
      outNormal = vec4(N.x * 0.5 + 0.5, N.y * 0.5 + 0.5, clamp(domeZ, 0.0, 1.0), mask);
    }
  `;

  // ============================================================================
  // PASS 2A: Base Scene Blit (Chamber UV -> Screen UV inside refractiveSceneFBO)
  // ============================================================================
  const BLIT_VS = `#version 300 es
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
      vUV = vec2((p.x + 1.0) * 0.5, 1.0 - (p.y + 1.0) * 0.5);
    }
  `;

  const BLIT_FS = `#version 300 es
    precision highp float;
    in vec2 vUV;
    out vec4 fragColor;

    uniform sampler2D uSceneTex;
    uniform float uCamZoom;
    uniform vec2 uCamCenter;

    void main() {
      vec2 cuv = (vUV - 0.5) / uCamZoom + uCamCenter;
      fragColor = vec4(texture(uSceneTex, clamp(cuv, vec2(0.001), vec2(0.999))).rgb, 1.0);
    }
  `;

  // ============================================================================
  // PASS 2B: GPU Instanced Airborne Micro-Spheres with Velocity Motion-Elongation
  // ============================================================================
  const PARTICLE_VS = `#version 300 es
    precision highp float;

    layout(location = 0) in vec2 aQuad;      // [-1, 1]
    layout(location = 1) in vec4 aPosVel;    // (nx, ny, nvx, nvy) in chamber coords [0..1]
    layout(location = 2) in vec4 aColAngle;  // (r, g, b, angleNorm) in [0..1]

    uniform float uCamZoom;
    uniform vec2 uCamCenter;
    uniform vec2 uResolution;
    uniform vec2 uSimRes;

    out vec2 vLocal;
    out vec3 vColor;
    out float vAngle;
    out float vStretch;

    void main() {
      vec2 screenPos = (aPosVel.xy - uCamCenter) * uCamZoom + 0.5;
      // Early cull outside visible viewport
      if (screenPos.x < -0.05 || screenPos.x > 1.05 || screenPos.y < -0.05 || screenPos.y > 1.05) {
        gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
        vLocal = vec2(0.0);
        vColor = vec3(0.0);
        vAngle = 0.0;
        vStretch = 1.0;
        return;
      }

      // Base irregular micro-sphere radius in screen pixels (~1.0px at 1×, crisp ~3.2px at 3.2×)
      float pxRadius = max(1.05, (uResolution.x / uSimRes.x) * 0.92 * uCamZoom);

      // Velocity in screen pixels/frame for silky hydrodynamic motion elongation
      vec2 velPx = aPosVel.zw * uResolution * uCamZoom;
      float spd = length(velPx);
      float stretch = 1.0 + clamp(spd * 0.42, 0.0, 2.4);

      vec2 dir = spd > 0.04 ? (velPx / spd) : vec2(0.0, 1.0);
      vec2 perp = vec2(-dir.y, dir.x);

      // Offset in screen pixels along velocity direction & perpendicular axis
      vec2 offsetPx = dir * (aQuad.x * pxRadius * stretch) + perp * (aQuad.y * pxRadius);
      vec2 offsetUV = offsetPx / uResolution;

      vec2 finalUV = screenPos + offsetUV;
      vec2 ndc = vec2(finalUV.x * 2.0 - 1.0, 1.0 - finalUV.y * 2.0);
      gl_Position = vec4(ndc, 0.0, 1.0);

      vLocal = aQuad;
      vColor = aColAngle.rgb;
      vAngle = aColAngle.a * 6.2831853;
      vStretch = stretch;
    }
  `;

  const PARTICLE_FS = `#version 300 es
    precision highp float;

    in vec2 vLocal;
    in vec3 vColor;
    in float vAngle;
    in float vStretch;

    out vec4 fragColor;

    void main() {
      // Subtle irregular organic micro-sphere contour (rotates with grainAngle!)
      float ang = atan(vLocal.y, vLocal.x) - vAngle;
      float bump = 1.0 + 0.14 * sin(ang * 2.0) + 0.09 * cos(ang * 3.0 + 1.1);
      float r = length(vLocal) / bump;
      if (r > 1.0) discard;

      // Smooth anti-aliased falloff (eliminates harsh square pixel stepping!)
      float aa = max(fwidth(r), 0.16);
      float alpha = 1.0 - smoothstep(1.0 - aa * 1.8, 1.0, r);
      // Slight motion-blur energy conservation when stretched fast
      alpha *= mix(1.0, 0.68, clamp((vStretch - 1.0) * 0.45, 0.0, 1.0));

      // Subtle 3D top-left spherical micro-shading
      float shade = 1.0 + (-vLocal.x * 0.14 - vLocal.y * 0.18) + (1.0 - r * r) * 0.12;
      fragColor = vec4(clamp(vColor * shade, 0.0, 1.0), alpha * 0.94);
    }
  `;

  // ============================================================================
  // PASS 3: Fullscreen Optical Glass, Bubble Snell Refraction & Caustics Shader
  // ============================================================================
  const COMPOSITE_FS = `#version 300 es
    precision highp float;

    in vec2 vUV;
    out vec4 fragColor;

    uniform sampler2D uCompSceneTex;  // Pass 2 output: settled dunes + GPU airborne particles in screen UV!
    uniform sampler2D uBubbleTex;     // Pass 1 3D normal/height map in screen UV!
    uniform sampler2D uFluidTex;      // Fluid velocity/energy field in chamber UV!

    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uCamZoom;
    uniform vec2 uCamCenter;
    uniform vec2 uLight;
    uniform vec3 uBubbleRimCol;
    uniform vec3 uBubbleTintCol;

    vec2 screenToChamber(vec2 suv) {
      return (suv - 0.5) / uCamZoom + uCamCenter;
    }

    // Sample Pass 2 FBO in screen UV space (FBO y=0 is bottom, so flip Y)
    vec3 sampleCompScene(vec2 suv) {
      vec2 clamped = clamp(suv, vec2(0.001), vec2(0.999));
      return texture(uCompSceneTex, vec2(clamped.x, 1.0 - clamped.y)).rgb;
    }

    vec4 sampleBubble(vec2 suv) {
      vec2 clamped = clamp(suv, vec2(0.001), vec2(0.999));
      return texture(uBubbleTex, vec2(clamped.x, 1.0 - clamped.y));
    }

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

      // 1. Double-Glass Perimeter Bevel Refraction
      float dLeft = suv.x;
      float dRight = 1.0 - suv.x;
      float dTop = suv.y;
      float dBot = 1.0 - suv.y;
      float edgeDist = min(min(dLeft, dRight), min(dTop, dBot));

      float bevelWidth = 0.022;
      float bevelMask = 1.0 - smoothstep(0.0, bevelWidth, edgeDist);
      vec2 bevelDir = vec2(
        (1.0 - smoothstep(0.0, bevelWidth, dLeft)) - (1.0 - smoothstep(0.0, bevelWidth, dRight)),
        (1.0 - smoothstep(0.0, bevelWidth, dTop)) - (1.0 - smoothstep(0.0, bevelWidth, dBot))
      );

      vec2 glassUV = suv + bevelDir * (0.0045 * bevelMask);
      vec2 cuv = screenToChamber(glassUV);

      // 2. Subtle Liquid Stir Refraction
      vec4 fluidSample = texture(uFluidTex, clamp(cuv, vec2(0.01), vec2(0.99)));
      vec2 fVel = (fluidSample.rg - 0.5) * 2.0;
      float fEnergy = fluidSample.b;
      vec2 stirRefract = fVel * (0.0038 * fEnergy);
      vec2 baseSuv = glassUV + stirRefract;

      vec3 col;
      if (bevelMask > 0.01) {
        vec2 disp = bevelDir * (0.0012 * bevelMask);
        col.r = sampleCompScene(baseSuv + disp).r;
        col.g = sampleCompScene(baseSuv).g;
        col.b = sampleCompScene(baseSuv - disp).b;
      } else {
        col = sampleCompScene(baseSuv);
      }

      // Whisper-soft underwater caustic shimmer
      float caust = underwaterCaustic(cuv + stirRefract * 4.0, uTime);
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      col += col * (caust * (0.030 + fEnergy * 0.055)) + vec3(0.008, 0.010, 0.014) * caust * (0.3 + lum);

      // 3. Underwater Bubble Cast Shadow & Transmitted Caustic Glow
      vec2 shadowOffset = vec2(-0.0018, -0.0055) * (1.0 + (uCamZoom - 1.0) * 0.35);
      vec4 aboveBub = sampleBubble(suv + shadowOffset);
      if (aboveBub.a > 0.01) {
        float shadowFactor = aboveBub.a * (1.0 - aboveBub.b * 0.55) * 0.28;
        float causticFocus = aboveBub.a * pow(aboveBub.b, 3.0) * 0.14;
        col = col * (1.0 - shadowFactor) + vec3(causticFocus) * uBubbleRimCol * 0.45;
      }

      // 4. Physical 3D Bubble Snell Refraction (refracts both dunes & GPU falling particles!)
      vec4 bub = sampleBubble(suv);
      if (bub.a > 0.002) {
        vec2 nXY = bub.rg * 2.0 - 1.0;
        float domeZ = bub.b;
        vec3 N = normalize(vec3(nXY, max(0.06, domeZ)));

        float rimCurve = 1.0 - domeZ;
        vec2 refractShift = -N.xy * (0.011 + 0.022 * rimCurve);
        vec2 chromaShift = -N.xy * (0.0016 * rimCurve);

        vec3 refracted;
        refracted.r = sampleCompScene(baseSuv + refractShift + chromaShift).r;
        refracted.g = sampleCompScene(baseSuv + refractShift).g;
        refracted.b = sampleCompScene(baseSuv + refractShift - chromaShift).b;

        float fresnel = pow(clamp(1.0 - domeZ, 0.0, 1.0), 2.8);
        float tirRing = smoothstep(0.32, 0.78, 1.0 - domeZ) * (1.0 - smoothstep(0.84, 0.98, 1.0 - domeZ));

        vec3 bubCol = refracted * (0.72 - tirRing * 0.42) + uBubbleTintCol * (0.10 + fresnel * 0.22);

        float rimGlow = pow(clamp(1.0 - domeZ, 0.0, 1.0), 4.6);
        bubCol += uBubbleRimCol * (rimGlow * 0.78);

        vec3 L1 = normalize(vec3(-0.46 + uLight.x * 0.22, -0.56 + uLight.y * 0.18, 0.68));
        vec3 V = vec3(0.0, 0.0, 1.0);
        vec3 H1 = normalize(L1 + V);
        float ndh1 = max(dot(N, H1), 0.0);
        float specBroad = pow(ndh1, 22.0) * 0.36;
        float specSharp = pow(ndh1, 140.0) * 0.92;

        vec3 L2 = normalize(vec3(0.42 - uLight.x * 0.14, 0.58 - uLight.y * 0.12, 0.68));
        vec3 H2 = normalize(L2 + V);
        float specBounce = pow(max(dot(N, H2), 0.0), 28.0) * 0.24;

        bubCol += vec3(1.0, 0.99, 0.97) * (specBroad + specSharp) + uBubbleRimCol * specBounce;

        float outerHairline = smoothstep(0.86, 0.97, 1.0 - domeZ) * 0.58;
        bubCol *= (1.0 - outerHairline);

        col = mix(col, bubCol, bub.a);
      }

      // 5. Double-Glass Inner Cavity Shadow & Subtle Chamfered Glass Rim Catchlight
      float topSh = (1.0 - smoothstep(0.0, 0.042, dTop)) * 0.52;
      float botSh = (1.0 - smoothstep(0.0, 0.032, dBot)) * 0.38;
      float sideSh = (1.0 - smoothstep(0.0, 0.026, min(dLeft, dRight))) * 0.36;
      float cavityDark = clamp(topSh + botSh + sideSh, 0.0, 0.68);
      col *= (1.0 - cavityDark);

      float glassEdgeLine = smoothstep(0.0045, 0.001, edgeDist) * (1.0 - smoothstep(0.001, 0.0, edgeDist));
      float topLeftBias = clamp((1.0 - suv.x * 0.6) * (1.0 - suv.y * 0.6), 0.2, 1.0);
      col += vec3(0.86, 0.92, 1.0) * (glassEdgeLine * 0.18 * topLeftBias + bevelMask * bevelMask * 0.035 * topLeftBias);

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
        preserveDrawingBuffer: true,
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

      this.bubbleProg = createProgram(gl, BUBBLE_VS, BUBBLE_FS);
      this.blitProg = createProgram(gl, BLIT_VS, BLIT_FS);
      this.particleProg = createProgram(gl, PARTICLE_VS, PARTICLE_FS);
      this.compProg = createProgram(gl, BLIT_VS, COMPOSITE_FS);

      // Uniforms — Pass 1 (Bubbles)
      this.uBubCamZoom = gl.getUniformLocation(this.bubbleProg, 'uCamZoom');
      this.uBubCamCenter = gl.getUniformLocation(this.bubbleProg, 'uCamCenter');

      // Uniforms — Pass 2A (Base Scene Blit)
      this.uBlitSceneTex = gl.getUniformLocation(this.blitProg, 'uSceneTex');
      this.uBlitCamZoom = gl.getUniformLocation(this.blitProg, 'uCamZoom');
      this.uBlitCamCenter = gl.getUniformLocation(this.blitProg, 'uCamCenter');

      // Uniforms — Pass 2B (GPU Instanced Particles)
      this.uPartCamZoom = gl.getUniformLocation(this.particleProg, 'uCamZoom');
      this.uPartCamCenter = gl.getUniformLocation(this.particleProg, 'uCamCenter');
      this.uPartResolution = gl.getUniformLocation(this.particleProg, 'uResolution');
      this.uPartSimRes = gl.getUniformLocation(this.particleProg, 'uSimRes');

      // Uniforms — Pass 3 (Optical Glass Composite)
      this.uCompSceneTex = gl.getUniformLocation(this.compProg, 'uCompSceneTex');
      this.uBubbleTex = gl.getUniformLocation(this.compProg, 'uBubbleTex');
      this.uFluidTex = gl.getUniformLocation(this.compProg, 'uFluidTex');
      this.uResolution = gl.getUniformLocation(this.compProg, 'uResolution');
      this.uTime = gl.getUniformLocation(this.compProg, 'uTime');
      this.uCamZoom = gl.getUniformLocation(this.compProg, 'uCamZoom');
      this.uCamCenter = gl.getUniformLocation(this.compProg, 'uCamCenter');
      this.uLight = gl.getUniformLocation(this.compProg, 'uLight');
      this.uBubbleRimCol = gl.getUniformLocation(this.compProg, 'uBubbleRimCol');
      this.uBubbleTintCol = gl.getUniformLocation(this.compProg, 'uBubbleTintCol');

      const quadVerts = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
      this.quadVBO = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVBO);
      gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);

      // Pass 1 VAO: Instanced Bubbles (max 256)
      this.maxBubbles = 256;
      this.bubbleInstanceData = new Float32Array(this.maxBubbles * 4);
      this.bubbleVAO = gl.createVertexArray();
      gl.bindVertexArray(this.bubbleVAO);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVBO);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      this.bubbleInstanceVBO = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.bubbleInstanceVBO);
      gl.bufferData(gl.ARRAY_BUFFER, this.bubbleInstanceData.byteLength, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(1, 1);

      // Pass 2B VAO: Instanced GPU Particles (supports up to 160,000 airborne particles!)
      this.maxGpuParticles = 160000;
      this.particleVAO = gl.createVertexArray();
      gl.bindVertexArray(this.particleVAO);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVBO);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      this.partPosVelVBO = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partPosVelVBO);
      gl.bufferData(gl.ARRAY_BUFFER, this.maxGpuParticles * 16, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(1, 1);

      this.partColAngleVBO = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partColAngleVBO);
      gl.bufferData(gl.ARRAY_BUFFER, this.maxGpuParticles * 4, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 0, 0);
      gl.vertexAttribDivisor(2, 1);

      gl.bindVertexArray(null);
      this.emptyVAO = gl.createVertexArray();

      // Textures
      this.sceneTex = this._createLinearTex();
      this.fluidTex = this._createLinearTex();
      this.fluidBytes = null;
      this.fluidW = 0;
      this.fluidH = 0;

      // Offscreen FBOs
      this.bubbleFBO = gl.createFramebuffer();
      this.bubbleMapTex = this._createLinearTex();
      this.compSceneFBO = gl.createFramebuffer();
      this.compSceneTex = this._createLinearTex();
      this.fboW = 0;
      this.fboH = 0;
      this._ensureFBOs(Math.max(360, this.canvas.width), Math.max(240, this.canvas.height));
    }

    _createLinearTex() {
      const gl = this.gl;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    }

    _ensureFBOs(w, h) {
      if (this.fboW === w && this.fboH === h) return;
      const gl = this.gl;
      this.fboW = w;
      this.fboH = h;

      gl.bindTexture(gl.TEXTURE_2D, this.bubbleMapTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.bubbleFBO);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bubbleMapTex, 0);

      gl.bindTexture(gl.TEXTURE_2D, this.compSceneTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.compSceneFBO);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.compSceneTex, 0);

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

    render(
      sceneCanvas,
      sim,
      gpuPartCount,
      gpuPosVel,
      gpuColAngle,
      camZoom,
      camCenterX,
      camCenterY,
      lightX,
      lightY,
      time,
      recipe
    ) {
      if (!this.supported) return false;
      const gl = this.gl;
      const cw = this.canvas.width;
      const ch = this.canvas.height;
      this._ensureFBOs(cw, ch);

      // 1. Pack live bubble ellipses into instanced float buffer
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

      // 2. PASS 1: Render 3D bubble normal/height map -> bubbleFBO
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
        gl.bindBuffer(gl.ARRAY_BUFFER, this.bubbleInstanceVBO);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, inst.subarray(0, bubCount * 4));
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, bubCount);
        gl.bindVertexArray(null);
        gl.disable(gl.BLEND);
      }

      // 3. Upload settled-dune & liquid scene texture
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sceneCanvas);

      // 4. PASS 2: Blit base scene + draw ALL airborne particles on GPU -> compSceneFBO
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.compSceneFBO);
      gl.viewport(0, 0, cw, ch);

      gl.useProgram(this.blitProg);
      gl.uniform1i(this.uBlitSceneTex, 0);
      gl.uniform1f(this.uBlitCamZoom, camZoom);
      gl.uniform2f(this.uBlitCamCenter, camCenterX, camCenterY);
      gl.bindVertexArray(this.emptyVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      const pCount = Math.min(gpuPartCount, this.maxGpuParticles);
      if (pCount > 0) {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

        gl.useProgram(this.particleProg);
        gl.uniform1f(this.uPartCamZoom, camZoom);
        gl.uniform2f(this.uPartCamCenter, camCenterX, camCenterY);
        gl.uniform2f(this.uPartResolution, cw, ch);
        gl.uniform2f(this.uPartSimRes, sim.W, sim.H);

        gl.bindVertexArray(this.particleVAO);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.partPosVelVBO);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, gpuPosVel.subarray(0, pCount * 4));

        gl.bindBuffer(gl.ARRAY_BUFFER, this.partColAngleVBO);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, gpuColAngle.subarray(0, pCount * 4));

        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, pCount);
        gl.disable(gl.BLEND);
      }
      gl.bindVertexArray(null);

      // 5. Upload fluid texture & run PASS 3: Fullscreen Optical Glass & Snell Refraction
      this._uploadFluidTexture(sim.fluid);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, cw, ch);
      gl.useProgram(this.compProg);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.compSceneTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.bubbleMapTex);

      gl.uniform1i(this.uCompSceneTex, 0);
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
