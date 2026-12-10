/**
 * Sand Art Frame — WebGL2 GPU Particle, Optical Glass & Nocturnal Bioluminescence Compositor
 *
 * Memory & Bandwidth Optimized 3-Pass GPU Pipeline:
 *  - preserveDrawingBuffer: false (saves ~17 MB VRAM; snapshot renders synchronously before readback)
 *  - Liquid backdrop gradient & radial lamp rendered procedurally in GLSL (zero CPU gradient fills)
 *  - Incremental texSubImage2D upload of dirty sandCanvas bounding box only (cuts CPU→GPU upload by ~90%)
 *  - Dynamic VBO sizing starting at 32K particles (640 KB VRAM, grows only on massive shake)
 *  - Pass 1 (Instanced Bubble Normal FBO, capped at 1080×720): 3D oblate domes
 *  - Pass 2 (Backdrop + Plume + Sand + GPU Instanced Particles -> compSceneFBO)
 *  - Pass 3 (Optical Glass, Snell Bubble Refraction, Caustics & Night Mode Flashlight/Phosphor Glow)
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
    layout(location = 1) in vec4 aBubble;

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
  // PASS 2A: Procedural Liquid Backdrop + Optical Plume + Settled Sand Texture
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

    uniform sampler2D uSandTex;
    uniform sampler2D uPlumeTex;
    uniform float uHasPlume;
    uniform float uCamZoom;
    uniform vec2 uCamCenter;
    uniform vec2 uLight;
    uniform vec3 uLiquidTop;
    uniform vec3 uLiquidMid;
    uniform vec3 uLiquidBottom;

    void main() {
      vec2 cuv = clamp((vUV - 0.5) / uCamZoom + uCamCenter, vec2(0.0005), vec2(0.9995));

      // 1. Procedural liquid backdrop gradient + soft submerged gallery lamp
      float gradT = clamp(cuv.y * 0.92 + cuv.x * 0.08, 0.0, 1.0);
      vec3 bg = gradT < 0.52
        ? mix(uLiquidTop, uLiquidMid, gradT / 0.52)
        : mix(uLiquidMid, uLiquidBottom, (gradT - 0.52) / 0.48);

      vec2 glowCenter = vec2(0.50 + uLight.x * 0.08, 0.38 + uLight.y * 0.06);
      float distGlow = length((cuv - glowCenter) * vec2(1.0, 0.72));
      float lamp = 1.0 - smoothstep(0.04, 0.72, distGlow);
      bg = bg * (1.0 - (1.0 - lamp) * 0.22) + vec3(0.065) * pow(lamp, 1.8);

      // 2. Subtle optical scatter plume veil (if active)
      if (uHasPlume > 0.5) {
        vec4 plume = texture(uPlumeTex, cuv);
        bg = mix(bg, plume.rgb, plume.a * 0.24);
      }

      // 3. Crisp settled mineral sand layer (alpha = 1 where sand exists, 0 in water)
      vec4 sand = texture(uSandTex, cuv);
      vec3 col = mix(bg, sand.rgb, sand.a);

      fragColor = vec4(col, 1.0);
    }
  `;

  // ============================================================================
  // PASS 2B: GPU Instanced Airborne Micro-Spheres with Velocity Motion-Elongation
  // ============================================================================
  const PARTICLE_VS = `#version 300 es
    precision highp float;

    layout(location = 0) in vec2 aQuad;
    layout(location = 1) in vec4 aPosVel;
    layout(location = 2) in vec4 aColAngle;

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
      if (screenPos.x < -0.05 || screenPos.x > 1.05 || screenPos.y < -0.05 || screenPos.y > 1.05) {
        gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
        vLocal = vec2(0.0);
        vColor = vec3(0.0);
        vAngle = 0.0;
        vStretch = 1.0;
        return;
      }

      float pxRadius = max(1.05, (uResolution.x / uSimRes.x) * 0.92 * uCamZoom);
      vec2 velPx = aPosVel.zw * uResolution * uCamZoom;
      float spd = length(velPx);
      float stretch = 1.0 + clamp(spd * 0.42, 0.0, 2.4);

      vec2 dir = spd > 0.04 ? (velPx / spd) : vec2(0.0, 1.0);
      vec2 perp = vec2(-dir.y, dir.x);

      vec2 offsetPx = dir * (aQuad.x * pxRadius * stretch) + perp * (aQuad.y * pxRadius);
      vec2 finalUV = screenPos + offsetPx / uResolution;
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
      float ang = atan(vLocal.y, vLocal.x) - vAngle;
      float bump = 1.0 + 0.14 * sin(ang * 2.0) + 0.09 * cos(ang * 3.0 + 1.1);
      float r = length(vLocal) / bump;
      if (r > 1.0) discard;

      float aa = max(fwidth(r), 0.16);
      float alpha = 1.0 - smoothstep(1.0 - aa * 1.8, 1.0, r);
      alpha *= mix(1.0, 0.68, clamp((vStretch - 1.0) * 0.45, 0.0, 1.0));

      float shade = 1.0 + (-vLocal.x * 0.14 - vLocal.y * 0.18) + (1.0 - r * r) * 0.12;
      fragColor = vec4(clamp(vColor * shade, 0.0, 1.0), alpha * 0.94);
    }
  `;

  // ============================================================================
  // PASS 3: Optical Glass, Snell Bubble Refraction & Nocturnal Bioluminescence
  // ============================================================================
  const COMPOSITE_FS = `#version 300 es
    precision highp float;

    in vec2 vUV;
    out vec4 fragColor;

    uniform sampler2D uCompSceneTex;
    uniform sampler2D uBubbleTex;
    uniform sampler2D uFluidTex;

    uniform vec2 uResolution;
    uniform float uTime;
    uniform float uCamZoom;
    uniform vec2 uCamCenter;
    uniform vec2 uLight;
    uniform vec3 uBubbleRimCol;
    uniform vec3 uBubbleTintCol;

    // Night mode uniforms: smooth transition [0..1], cursor flashlight (nx, ny, active), phosphor tint
    uniform float uNightMix;
    uniform vec3 uFlashlight;
    uniform vec3 uNightGlowCol;

    vec2 screenToChamber(vec2 suv) {
      return (suv - 0.5) / uCamZoom + uCamCenter;
    }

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
      float aspectRatio = uResolution.x / max(1.0, uResolution.y);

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

      // 4. Physical 3D Bubble Snell Refraction
      vec4 bub = sampleBubble(suv);
      float bubbleSpec = 0.0;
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

        bubbleSpec = (specBroad + specSharp + rimGlow * 0.35) * bub.a;
        bubCol += vec3(1.0, 0.99, 0.97) * (specBroad + specSharp) + uBubbleRimCol * specBounce;

        float outerHairline = smoothstep(0.86, 0.97, 1.0 - domeZ) * 0.58;
        bubCol *= (1.0 - outerHairline);

        col = mix(col, bubCol, bub.a);
      }

      // 5. Nocturnal Bioluminescence + Soft Museum Penlight (when Night Mode is active)
      if (uNightMix > 0.005) {
        float colLum = dot(col, vec3(0.299, 0.587, 0.114));
        // Soft warm-edged penlight beam centered at cursor (or subtle center moon-pool when idle)
        vec2 beamPos = uFlashlight.z > 0.01 ? uFlashlight.xy : vec2(0.5, 0.44);
        vec2 dBeam = (cuv - beamPos) * vec2(aspectRatio, 1.0);
        float beamDist = length(dBeam);
        float beamRadius = mix(0.22, 0.36, uFlashlight.z);
        float beam = exp(-beamDist * beamDist / (beamRadius * beamRadius * 0.45)) * (0.28 + 0.92 * uFlashlight.z);

        // Restrained phosphorescent glow on bright silica/gold grains & stirred fluid energy
        float phosphorMask = smoothstep(0.32, 0.85, colLum) * 0.42 + fEnergy * 0.14;
        vec3 nightAmbient = col * 0.19 + uNightGlowCol * phosphorMask * (0.45 + 0.55 * colLum);
        // Illuminated beam restores vivid mineral colors + warm museum penlight bloom
        vec3 beamLit = col * (0.95 + beam * 0.35) + vec3(1.0, 0.97, 0.92) * (beam * 0.035 + bubbleSpec * beam * 0.45);
        vec3 nightCol = mix(nightAmbient, beamLit, clamp(beam, 0.0, 1.0));
        col = mix(col, nightCol, uNightMix);
      }

      // 6. Double-Glass Inner Cavity Shadow & Subtle Chamfered Glass Rim Catchlight
      float topSh = (1.0 - smoothstep(0.0, 0.042, dTop)) * 0.52;
      float botSh = (1.0 - smoothstep(0.0, 0.032, dBot)) * 0.38;
      float sideSh = (1.0 - smoothstep(0.0, 0.026, min(dLeft, dRight))) * 0.36;
      float cavityDark = clamp(topSh + botSh + sideSh, 0.0, 0.68);
      col *= (1.0 - cavityDark);

      float glassEdgeLine = smoothstep(0.0045, 0.001, edgeDist) * (1.0 - smoothstep(0.001, 0.0, edgeDist));
      float topLeftBias = clamp((1.0 - suv.x * 0.6) * (1.0 - suv.y * 0.6), 0.2, 1.0);
      float rimDim = mix(1.0, 0.45, uNightMix);
      col += vec3(0.86, 0.92, 1.0) * (glassEdgeLine * 0.18 * topLeftBias + bevelMask * bevelMask * 0.035 * topLeftBias) * rimDim;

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

  function hexToVec3(hex) {
    const clean = hex.replace('#', '');
    return [
      parseInt(clean.slice(0, 2), 16) / 255,
      parseInt(clean.slice(2, 4), 16) / 255,
      parseInt(clean.slice(4, 6), 16) / 255,
    ];
  }

  class WebGLOptics {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = null;
      this.supported = false;

      // preserveDrawingBuffer: false saves ~17 MB VRAM & unlocks zero-copy page-flipping!
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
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

      // Uniforms — Pass 2A (Backdrop + Plume + Sand)
      this.uBlitSandTex = gl.getUniformLocation(this.blitProg, 'uSandTex');
      this.uBlitPlumeTex = gl.getUniformLocation(this.blitProg, 'uPlumeTex');
      this.uBlitHasPlume = gl.getUniformLocation(this.blitProg, 'uHasPlume');
      this.uBlitCamZoom = gl.getUniformLocation(this.blitProg, 'uCamZoom');
      this.uBlitCamCenter = gl.getUniformLocation(this.blitProg, 'uCamCenter');
      this.uBlitLight = gl.getUniformLocation(this.blitProg, 'uLight');
      this.uBlitLiqTop = gl.getUniformLocation(this.blitProg, 'uLiquidTop');
      this.uBlitLiqMid = gl.getUniformLocation(this.blitProg, 'uLiquidMid');
      this.uBlitLiqBot = gl.getUniformLocation(this.blitProg, 'uLiquidBottom');

      // Uniforms — Pass 2B (GPU Instanced Particles)
      this.uPartCamZoom = gl.getUniformLocation(this.particleProg, 'uCamZoom');
      this.uPartCamCenter = gl.getUniformLocation(this.particleProg, 'uCamCenter');
      this.uPartResolution = gl.getUniformLocation(this.particleProg, 'uResolution');
      this.uPartSimRes = gl.getUniformLocation(this.particleProg, 'uSimRes');

      // Uniforms — Pass 3 (Optical Glass Composite + Night Mode)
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
      this.uNightMix = gl.getUniformLocation(this.compProg, 'uNightMix');
      this.uFlashlight = gl.getUniformLocation(this.compProg, 'uFlashlight');
      this.uNightGlowCol = gl.getUniformLocation(this.compProg, 'uNightGlowCol');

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

      // Pass 2B VAO: Dynamic-capacity GPU Particle VBOs (start lean at 32K = 640 KB VRAM, grow on demand)
      this.vboCapacity = 32768;
      this.particleVAO = gl.createVertexArray();
      gl.bindVertexArray(this.particleVAO);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadVBO);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      this.partPosVelVBO = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partPosVelVBO);
      gl.bufferData(gl.ARRAY_BUFFER, this.vboCapacity * 16, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(1, 1);

      this.partColAngleVBO = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partColAngleVBO);
      gl.bufferData(gl.ARRAY_BUFFER, this.vboCapacity * 4, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 0, 0);
      gl.vertexAttribDivisor(2, 1);

      gl.bindVertexArray(null);
      this.emptyVAO = gl.createVertexArray();

      // Textures
      this.sandTex = this._createLinearTex();
      this.sandTexW = 0;
      this.sandTexH = 0;

      this.plumeTex = this._createLinearTex();
      this.plumeTexW = 0;
      this.plumeTexH = 0;

      this.fluidTex = this._createLinearTex();
      this.fluidBytes = null;
      this.fluidW = 0;
      this.fluidH = 0;

      // Offscreen FBOs
      this.bubbleFBO = gl.createFramebuffer();
      this.bubbleMapTex = this._createLinearTex();
      this.bubFboW = 0;
      this.bubFboH = 0;

      this.compSceneFBO = gl.createFramebuffer();
      this.compSceneTex = this._createLinearTex();
      this.compFboW = 0;
      this.compFboH = 0;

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

    _ensureParticleCapacity(needed) {
      if (needed <= this.vboCapacity) return;
      const gl = this.gl;
      while (this.vboCapacity < needed) {
        this.vboCapacity *= 2;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partPosVelVBO);
      gl.bufferData(gl.ARRAY_BUFFER, this.vboCapacity * 16, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.partColAngleVBO);
      gl.bufferData(gl.ARRAY_BUFFER, this.vboCapacity * 4, gl.DYNAMIC_DRAW);
    }

    _ensureFBOs(w, h) {
      const gl = this.gl;
      // Cap Pass 1 bubble normal FBO at 1080×720 (~50% VRAM savings on Retina displays, identical smooth normals!)
      const bw = Math.min(w, 1080);
      const bh = Math.min(h, 720);
      if (this.bubFboW !== bw || this.bubFboH !== bh) {
        this.bubFboW = bw;
        this.bubFboH = bh;
        gl.bindTexture(gl.TEXTURE_2D, this.bubbleMapTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.bubbleFBO);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.bubbleMapTex, 0);
      }

      if (this.compFboW !== w || this.compFboH !== h) {
        this.compFboW = w;
        this.compFboH = h;
        gl.bindTexture(gl.TEXTURE_2D, this.compSceneTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.compSceneFBO);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.compSceneTex, 0);
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    /**
     * Upload only the dirty bounding box of sandPixels via texSubImage2D!
     * Saves ~90% CPU→GPU texture bandwidth during normal trickling.
     */
    _uploadSandSubRegion(sandImageData, dirtyRect) {
      const gl = this.gl;
      const w = sandImageData.width;
      const h = sandImageData.height;

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sandTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

      if (this.sandTexW !== w || this.sandTexH !== h) {
        this.sandTexW = w;
        this.sandTexH = h;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sandImageData);
        return;
      }

      if (!dirtyRect || !dirtyRect.dirty) return;

      const x = dirtyRect.minX;
      const y = dirtyRect.minY;
      const rw = dirtyRect.maxX - x;
      const rh = dirtyRect.maxY - y;
      if (rw <= 0 || rh <= 0) return;

      // Full frame dirty -> direct fast upload
      if (rw >= w && rh >= h) {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, sandImageData);
        return;
      }

      // Partial dirty bounding box -> upload only the changed rows via UNPACK_ROW_LENGTH / UNPACK_SKIP!
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, w);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, sandImageData.data);
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    }

    _uploadPlume(plumeImageData, hasPlume) {
      if (!hasPlume || !plumeImageData) return;
      const gl = this.gl;
      const w = plumeImageData.width;
      const h = plumeImageData.height;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.plumeTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      if (this.plumeTexW !== w || this.plumeTexH !== h) {
        this.plumeTexW = w;
        this.plumeTexH = h;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, plumeImageData);
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, plumeImageData);
      }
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
      sandImageData,
      dirtyRect,
      plumeImageData,
      hasPlume,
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
      recipe,
      nightMix,
      flashX,
      flashY,
      flashActive
    ) {
      if (!this.supported) return false;
      const gl = this.gl;
      const cw = this.canvas.width;
      const ch = this.canvas.height;
      this._ensureFBOs(cw, ch);

      // 1. Pack live bubble ellipses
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
      gl.viewport(0, 0, this.bubFboW, this.bubFboH);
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

      // 3. Incrementally upload changed sand sub-region & plume veil
      this._uploadSandSubRegion(sandImageData, dirtyRect);
      this._uploadPlume(plumeImageData, hasPlume);

      // 4. PASS 2: Procedural Liquid + Plume + Sand + GPU Instanced Particles -> compSceneFBO
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.compSceneFBO);
      gl.viewport(0, 0, cw, ch);

      gl.useProgram(this.blitProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sandTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.plumeTex);

      gl.uniform1i(this.uBlitSandTex, 0);
      gl.uniform1i(this.uBlitPlumeTex, 1);
      gl.uniform1f(this.uBlitHasPlume, hasPlume ? 1.0 : 0.0);
      gl.uniform1f(this.uBlitCamZoom, camZoom);
      gl.uniform2f(this.uBlitCamCenter, camCenterX, camCenterY);
      gl.uniform2f(this.uBlitLight, lightX, lightY);

      const liqTop = hexToVec3(recipe.liquidTop);
      const liqMid = hexToVec3(recipe.liquidMid);
      const liqBot = hexToVec3(recipe.liquidBottom);
      gl.uniform3f(this.uBlitLiqTop, liqTop[0], liqTop[1], liqTop[2]);
      gl.uniform3f(this.uBlitLiqMid, liqMid[0], liqMid[1], liqMid[2]);
      gl.uniform3f(this.uBlitLiqBot, liqBot[0], liqBot[1], liqBot[2]);

      gl.bindVertexArray(this.emptyVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      const pCount = Math.min(gpuPartCount, gpuPosVel.length >> 2);
      if (pCount > 0) {
        this._ensureParticleCapacity(pCount);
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

      // 5. PASS 3: Fullscreen Optical Glass, Snell Refraction & Night Mode Flashlight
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

      gl.uniform1f(this.uNightMix, nightMix);
      gl.uniform3f(this.uFlashlight, flashX, flashY, flashActive);
      const ng = recipe.nightGlow || [210, 225, 255];
      gl.uniform3f(this.uNightGlowCol, ng[0] / 255, ng[1] / 255, ng[2] / 255);

      gl.bindVertexArray(this.emptyVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);

      return true;
    }
  }

  SandArt.WebGLOptics = WebGLOptics;
})(window);
