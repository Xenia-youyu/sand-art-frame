/**
 * Sand Art Frame — Main Application Controller
 *
 * Orchestrates:
 *  - Fluid vortex stirring on pointer hover/move (without holding click)
 *  - Left-click hold to lift, drag, shake with Newtonian inertial coupling & spring-damped desk landing
 *  - Seamless 180° physical frame flip (triggers authentic bubble-barrier sand trickling)
 *  - One-click multi-layer sand recipe switching
 *  - High-resolution gallery PNG snapshot capture ("定格拍照")
 *  - Keyboard accessibility (F = flip, S = snapshot, Space = gentle shake, 1-5 = recipes)
 */
(function (global) {
  'use strict';

  const SandArt = (global.SandArt = global.SandArt || {});

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  function init() {
    const frameEl = document.getElementById('sand-frame');
    const chamberEl = document.getElementById('frame-chamber');
    const canvasEl = document.getElementById('sand-canvas');
    const stirCursorEl = document.getElementById('stir-cursor');
    const shutterFlashEl = document.getElementById('shutter-flash');
    const recipeListEl = document.getElementById('recipe-list');
    const activeRecipeLabelEl = document.getElementById('active-recipe-label');
    const hintStirEl = document.getElementById('hint-stir');
    const hintShakeEl = document.getElementById('hint-shake');
    const hintZoomEl = document.getElementById('hint-zoom');
    const btnNight = document.getElementById('btn-night');
    const btnNightLabel = document.getElementById('btn-night-label');
    const nightModeBadge = document.getElementById('night-mode-badge');
    const btnZoom = document.getElementById('btn-zoom');
    const btnZoomLabel = document.getElementById('btn-zoom-label');
    const zoomHudEl = document.getElementById('zoom-hud');
    const zoomHudValueEl = document.getElementById('zoom-hud-value');
    const btnZoomIn = document.getElementById('btn-zoom-in');
    const btnZoomOut = document.getElementById('btn-zoom-out');
    const btnZoomReset = document.getElementById('btn-zoom-reset');
    const btnFlip = document.getElementById('btn-flip');
    const btnSnapshot = document.getElementById('btn-snapshot');

    const toastEl = document.getElementById('snapshot-toast');
    const toastThumbEl = document.getElementById('snapshot-thumb');
    const toastMetaEl = document.getElementById('snapshot-meta');
    const toastDlEl = document.getElementById('snapshot-download');
    const toastCloseEl = document.getElementById('snapshot-close');

    // Initialize 1080×720 ultra-fine micro-silica physics simulation:
    // 1080×720 (~235k sub-pixel razor-sharp grains) on desktop, 720×480 on compact mobile
    let activeRecipe = SandArt.RECIPES[0];
    const isCompactViewport = window.innerWidth < 640;
    const initialW = isCompactViewport ? 720 : 1080;
    const initialH = isCompactViewport ? 480 : 720;
    const sim = new SandArt.SandSimulation(initialW, initialH, activeRecipe);
    const renderer = new SandArt.SandRenderer(canvasEl, sim);

    // Physical frame spring state (for grab -> lift -> shake -> drop back onto desk)
    const phys = {
      isGrabbed: false,
      pointerId: null,
      grabStartClientX: 0,
      grabStartClientY: 0,
      targetX: 0,
      targetY: 0,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      prevVx: 0,
      prevVy: 0,
      lift: 0,
      liftVel: 0,
      tiltX: 0,
      tiltY: 0,
      tiltZ: 0,
    };

    // Seamless 180° flip animation state
    const flip = {
      active: false,
      elapsed: 0,
      duration: 0.64,
      angleDeg: 0,
    };

    // Cursor water-stir tracking
    const stir = {
      inside: false,
      lastNx: 0.5,
      lastNy: 0.5,
      hasLast: false,
      activeTimer: 0,
      touchHoldTimer: null,
    };

    // Smooth macro zoom camera controller (1.0× to 4.0×, zoom-to-cursor + right-drag pan)
    const cam = {
      zoom: 1.0,
      targetZoom: 1.0,
      cx: 0.5,
      cy: 0.5,
      targetCx: 0.5,
      targetCy: 0.5,
      isPanning: false,
      panStartClientX: 0,
      panStartClientY: 0,
      panStartCx: 0.5,
      panStartCy: 0.5,
      hintTimer: 0,
    };

    let toastTimer = null;

    function clampCamTarget() {
      cam.targetZoom = clamp(cam.targetZoom, 1.0, 4.0);
      if (cam.targetZoom <= 1.01) {
        cam.targetZoom = 1.0;
        cam.targetCx = 0.5;
        cam.targetCy = 0.5;
      } else {
        const half = 0.5 / cam.targetZoom;
        cam.targetCx = clamp(cam.targetCx, half, 1 - half);
        cam.targetCy = clamp(cam.targetCy, half, 1 - half);
      }
      syncZoomUI();
    }

    function syncZoomUI() {
      const zoomed = cam.targetZoom > 1.02;
      btnZoom.setAttribute('aria-pressed', String(zoomed));
      btnZoomLabel.textContent = zoomed ? `${cam.targetZoom.toFixed(1)}×` : '放大';
      zoomHudEl.hidden = !zoomed;
      if (zoomed) {
        zoomHudValueEl.textContent = `${cam.targetZoom.toFixed(1)}×`;
      }
    }

    function zoomAroundScreenPoint(nextZoom, screenNx, screenNy) {
      const clampedNext = clamp(nextZoom, 1.0, 4.0);
      // Preserve the exact world point underneath (screenNx, screenNy) while zooming!
      const worldX = cam.targetCx + (screenNx - 0.5) / cam.targetZoom;
      const worldY = cam.targetCy + (screenNy - 0.5) / cam.targetZoom;
      cam.targetZoom = clampedNext;
      if (clampedNext <= 1.01) {
        cam.targetZoom = 1.0;
        cam.targetCx = 0.5;
        cam.targetCy = 0.5;
      } else {
        cam.targetCx = worldX - (screenNx - 0.5) / clampedNext;
        cam.targetCy = worldY - (screenNy - 0.5) / clampedNext;
      }
      cam.hintTimer = 0.45;
      clampCamTarget();
    }

    function screenToWorldNorm(screenNx, screenNy) {
      return [
        clamp(cam.cx + (screenNx - 0.5) / cam.zoom, 0, 1),
        clamp(cam.cy + (screenNy - 0.5) / cam.zoom, 0, 1),
      ];
    }

    // Prevent clicks on the in-chamber zoom HUD from stirring or grabbing the frame
    zoomHudEl.addEventListener('pointerdown', (e) => e.stopPropagation());
    zoomHudEl.addEventListener('pointermove', (e) => e.stopPropagation());

    btnZoom.addEventListener('click', () => {
      // Cycle sleek macro presets: 1.0× -> 2.0× -> 3.2× -> 1.0×
      let next = 2.0;
      if (cam.targetZoom >= 2.8) next = 1.0;
      else if (cam.targetZoom >= 1.6) next = 3.2;
      zoomAroundScreenPoint(next, 0.5, 0.5);
    });

    btnZoomIn.addEventListener('click', () => {
      zoomAroundScreenPoint(cam.targetZoom + 0.5, 0.5, 0.5);
    });

    btnZoomOut.addEventListener('click', () => {
      zoomAroundScreenPoint(cam.targetZoom - 0.5, 0.5, 0.5);
    });

    btnZoomReset.addEventListener('click', () => {
      zoomAroundScreenPoint(1.0, 0.5, 0.5);
    });

    // ------------------------------------------------------------------------
    // Recipe Swatch Dock Construction & Theme Application
    // ------------------------------------------------------------------------
    function applyThemeTokens(recipe) {
      const root = document.documentElement.style;
      root.setProperty('--ambient-bg', recipe.ambientBg);
      root.setProperty('--ambient-glow', recipe.ambientGlow);
      root.setProperty('--frame-border', recipe.frameBorder);
      root.setProperty('--frame-edge', recipe.frameEdge);
      root.setProperty('--frame-inner-lip', recipe.frameInnerLip);
      activeRecipeLabelEl.textContent = recipe.name;
    }

    function buildRecipeButtons() {
      recipeListEl.innerHTML = '';
      SandArt.RECIPES.forEach((recipe, index) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'recipe-btn';
        btn.dataset.recipeId = recipe.id;
        btn.setAttribute('aria-pressed', String(recipe.id === activeRecipe.id));
        btn.setAttribute('aria-label', `${recipe.name}：${recipe.desc}`);
        btn.title = `${recipe.name}（快捷键 ${index + 1}）· ${recipe.desc}`;

        const swatch = document.createElement('span');
        swatch.className = 'recipe-swatch';
        swatch.setAttribute('aria-hidden', 'true');
        swatch.style.background = `linear-gradient(155deg, ${recipe.swatches[3]} 0%, ${recipe.swatches[2]} 28%, ${recipe.swatches[1]} 62%, ${recipe.swatches[0]} 100%)`;

        const label = document.createElement('span');
        label.className = 'recipe-btn-label';
        label.textContent = recipe.name;

        btn.appendChild(swatch);
        btn.appendChild(label);

        btn.addEventListener('click', () => selectRecipe(recipe.id));
        recipeListEl.appendChild(btn);
      });
    }

    function selectRecipe(recipeId) {
      const next = SandArt.getRecipe(recipeId);
      activeRecipe = next;
      applyThemeTokens(next);
      sim.setRecipe(next);

      const buttons = recipeListEl.querySelectorAll('.recipe-btn');
      buttons.forEach((btn) => {
        btn.setAttribute('aria-pressed', String(btn.dataset.recipeId === next.id));
      });
    }

    // Night mode toggle (dim studio + bioluminescent sand glow + cursor penlight)
    let isNightMode = false;
    function toggleNightMode(forceVal) {
      isNightMode = typeof forceVal === 'boolean' ? forceVal : !isNightMode;
      document.body.classList.toggle('is-night', isNightMode);
      btnNight.setAttribute('aria-pressed', String(isNightMode));
      btnNightLabel.textContent = isNightMode ? '开灯' : '夜间';
      nightModeBadge.hidden = !isNightMode;
      renderer.setNightMode(isNightMode);
    }
    btnNight.addEventListener('click', () => toggleNightMode());

    buildRecipeButtons();
    applyThemeTokens(activeRecipe);

    // ------------------------------------------------------------------------
    // Interaction 1 & 2:
    //   - Hover/Move (no left-button held): Stir fluid into swirling vortices
    //   - Left-click hold & drag: Lift frame off desk, shake with inertia, spring-drop on release
    // ------------------------------------------------------------------------
    function updateStirCursor(clientX, clientY, visible) {
      if (!visible || phys.isGrabbed || flip.active) {
        stirCursorEl.classList.remove('is-visible');
        return;
      }
      const rect = chamberEl.getBoundingClientRect();
      const lx = clientX - rect.left;
      const ly = clientY - rect.top;
      stirCursorEl.style.transform = `translate3d(${lx.toFixed(1)}px, ${ly.toFixed(1)}px, 0)`;
      stirCursorEl.classList.add('is-visible');
    }

    function handleStirMove(clientX, clientY) {
      if (flip.active || cam.isPanning) return;
      const rect = chamberEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const screenNx = clamp((clientX - rect.left) / rect.width, 0, 1);
      const screenNy = clamp((clientY - rect.top) / rect.height, 0, 1);
      // Map screen cursor accurately through macro zoom camera so stirring hits the exact magnified spot!
      const [nx, ny] = screenToWorldNorm(screenNx, screenNy);

      if (stir.hasLast) {
        const dx = nx - stir.lastNx;
        const dy = ny - stir.lastNy;
        if (Math.hypot(dx, dy) > 0.0004) {
          sim.stirWater(nx, ny, dx, dy);
          stir.activeTimer = 0.25;
        }
      }
      stir.lastNx = nx;
      stir.lastNy = ny;
      stir.hasLast = true;

      // Subtle dynamic light reflection shift & Night Mode penlight target
      renderer.setLightShift((screenNx - 0.5) * 2, (screenNy - 0.5) * 2);
      renderer.setFlashlight(nx, ny, true);
      updateStirCursor(clientX, clientY, true);
    }

    function startGrab(e) {
      if (flip.active) return;
      phys.isGrabbed = true;
      phys.pointerId = e.pointerId;
      phys.grabStartClientX = e.clientX - phys.x;
      phys.grabStartClientY = e.clientY - phys.y;
      phys.targetX = phys.x;
      phys.targetY = phys.y;

      frameEl.classList.add('is-grabbed');
      hintShakeEl.classList.add('is-active');
      hintStirEl.classList.remove('is-active');
      stirCursorEl.classList.remove('is-visible');
      stir.hasLast = false;

      if (frameEl.setPointerCapture) {
        try {
          frameEl.setPointerCapture(e.pointerId);
        } catch (_) {
          // Ignore if synthetic event cannot capture
        }
      }
    }

    function endGrab() {
      if (!phys.isGrabbed) return;
      phys.isGrabbed = false;
      phys.pointerId = null;
      phys.targetX = 0;
      phys.targetY = 0;

      frameEl.classList.remove('is-grabbed');
      hintShakeEl.classList.remove('is-active');

      // Subtle tactile desk-landing vertical settle jolt
      sim.applyShakeImpulse(-phys.vx * 0.0012, 1.15);
    }

    frameEl.addEventListener('pointerenter', (e) => {
      stir.inside = true;
      stir.hasLast = false;
      if (!phys.isGrabbed && e.pointerType !== 'touch') {
        updateStirCursor(e.clientX, e.clientY, true);
      }
    });

    frameEl.addEventListener('pointerleave', () => {
      stir.inside = false;
      stir.hasLast = false;
      stirCursorEl.classList.remove('is-visible');
      renderer.setFlashlight(0.5, 0.44, false);
      if (!phys.isGrabbed) {
        renderer.setLightShift(0, 0);
      }
    });

    // Scroll wheel zoom directly toward cursor point inside the sand frame
    frameEl.addEventListener(
      'wheel',
      (e) => {
        if (flip.active) return;
        e.preventDefault();
        const rect = chamberEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const sx = clamp((e.clientX - rect.left) / rect.width, 0, 1);
        const sy = clamp((e.clientY - rect.top) / rect.height, 0, 1);
        const factor = Math.exp(-e.deltaY * 0.0018);
        zoomAroundScreenPoint(cam.targetZoom * factor, sx, sy);
        stir.hasLast = false;
      },
      { passive: false }
    );

    // Suppress context menu when right-dragging to pan the zoomed macro view
    frameEl.addEventListener('contextmenu', (e) => {
      if (cam.targetZoom > 1.02 || cam.isPanning) {
        e.preventDefault();
      }
    });

    frameEl.addEventListener('pointerdown', (e) => {
      // Right-click or middle-click drag pans smoothly when zoomed in!
      if ((e.button === 2 || e.button === 1) && cam.targetZoom > 1.02) {
        e.preventDefault();
        cam.isPanning = true;
        cam.panStartClientX = e.clientX;
        cam.panStartClientY = e.clientY;
        cam.panStartCx = cam.targetCx;
        cam.panStartCy = cam.targetCy;
        frameEl.classList.add('is-panning');
        stirCursorEl.classList.remove('is-visible');
        stir.hasLast = false;
        if (frameEl.setPointerCapture) {
          try {
            frameEl.setPointerCapture(e.pointerId);
          } catch (_) {
            // ignore
          }
        }
        return;
      }

      if (e.button !== 0 && e.pointerType === 'mouse') return;

      if (e.pointerType === 'touch') {
        // On touch devices: immediate drag stirs water; holding still for 220ms grabs & shakes frame
        stir.hasLast = false;
        const startX = e.clientX;
        const startY = e.clientY;
        clearTimeout(stir.touchHoldTimer);
        stir.touchHoldTimer = setTimeout(() => {
          startGrab(e);
        }, 220);
        frameEl.dataset.touchStartX = String(startX);
        frameEl.dataset.touchStartY = String(startY);
        return;
      }

      // Mouse / pen primary button press immediately lifts & grabs the entire frame for shaking!
      e.preventDefault();
      startGrab(e);
    });

    window.addEventListener('pointermove', (e) => {
      if (cam.isPanning) {
        const rect = chamberEl.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const dxNorm = (e.clientX - cam.panStartClientX) / (rect.width * cam.targetZoom);
          const dyNorm = (e.clientY - cam.panStartClientY) / (rect.height * cam.targetZoom);
          cam.targetCx = cam.panStartCx - dxNorm;
          cam.targetCy = cam.panStartCy - dyNorm;
          clampCamTarget();
        }
        return;
      }

      if (phys.isGrabbed) {
        const rawX = e.clientX - phys.grabStartClientX;
        const rawY = e.clientY - phys.grabStartClientY;
        // Soft rubber-band clamping so the user can shake vigorously without losing the frame
        const maxX = Math.min(180, window.innerWidth * 0.22);
        const maxY = Math.min(110, window.innerHeight * 0.16);
        phys.targetX = maxX * Math.tanh(rawX / maxX);
        phys.targetY = maxY * Math.tanh(rawY / maxY);
        return;
      }

      if (e.pointerType === 'touch' && stir.touchHoldTimer) {
        const sx = Number(frameEl.dataset.touchStartX || 0);
        const sy = Number(frameEl.dataset.touchStartY || 0);
        if (Math.hypot(e.clientX - sx, e.clientY - sy) > 10) {
          clearTimeout(stir.touchHoldTimer);
          stir.touchHoldTimer = null;
        }
      }

      if (stir.inside || e.pointerType === 'touch') {
        const rect = chamberEl.getBoundingClientRect();
        if (
          e.clientX >= rect.left &&
          e.clientX <= rect.right &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom
        ) {
          handleStirMove(e.clientX, e.clientY);
        }
      }
    });

    window.addEventListener('pointerup', () => {
      if (cam.isPanning) {
        cam.isPanning = false;
        frameEl.classList.remove('is-panning');
      }
      if (stir.touchHoldTimer) {
        clearTimeout(stir.touchHoldTimer);
        stir.touchHoldTimer = null;
      }
      stir.hasLast = false;
      endGrab();
    });

    window.addEventListener('pointercancel', () => {
      if (cam.isPanning) {
        cam.isPanning = false;
        frameEl.classList.remove('is-panning');
      }
      if (stir.touchHoldTimer) {
        clearTimeout(stir.touchHoldTimer);
        stir.touchHoldTimer = null;
      }
      stir.hasLast = false;
      endGrab();
    });

    // ------------------------------------------------------------------------
    // Seamless 180° Frame Flip (Authentic Bubble-Barrier Sand Trickling)
    // ------------------------------------------------------------------------
    function triggerFlip() {
      if (flip.active || phys.isGrabbed) return;
      flip.active = true;
      flip.elapsed = 0;
      flip.angleDeg = 0;
      btnFlip.disabled = true;
      stirCursorEl.classList.remove('is-visible');
    }

    btnFlip.addEventListener('click', triggerFlip);

    // ------------------------------------------------------------------------
    // High-Resolution Gallery PNG Snapshot ("定格拍照")
    // ------------------------------------------------------------------------
    function triggerSnapshot() {
      // Crisp shutter flash animation
      shutterFlashEl.classList.remove('is-flashing');
      void shutterFlashEl.offsetWidth;
      shutterFlashEl.classList.add('is-flashing');

      const { dataUrl, filename } = renderer.exportSnapshot();

      // Automatic PNG download
      const link = document.createElement('a');
      link.href = dataUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      // Show Polaroid confirmation preview toast
      toastThumbEl.src = dataUrl;
      toastMetaEl.textContent = `${activeRecipe.name} · 1600×1140 PNG`;
      toastDlEl.href = dataUrl;
      toastDlEl.download = filename;
      toastEl.hidden = false;

      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toastEl.hidden = true;
      }, 6500);
    }

    btnSnapshot.addEventListener('click', triggerSnapshot);
    toastCloseEl.addEventListener('click', () => {
      toastEl.hidden = true;
      clearTimeout(toastTimer);
    });
    toastEl.addEventListener('pointerenter', () => {
      clearTimeout(toastTimer);
    });
    toastEl.addEventListener('pointerleave', () => {
      if (!toastEl.hidden) {
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
          toastEl.hidden = true;
        }, 3500);
      }
    });

    // ------------------------------------------------------------------------
    // Keyboard Accessibility & Shortcuts
    // ------------------------------------------------------------------------
    window.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const key = e.key.toLowerCase();

      if (key === 'f') {
        e.preventDefault();
        triggerFlip();
      } else if (key === 'l') {
        e.preventDefault();
        toggleNightMode();
      } else if (key === 's') {
        e.preventDefault();
        triggerSnapshot();
      } else if (key === ' ' && document.activeElement === frameEl) {
        e.preventDefault();
        // Tactile physical kick on keyboard Space
        phys.vx += (Math.random() - 0.5) * 900;
        phys.vy -= 420;
        sim.triggerGentleShake();
      } else if (key === '+' || key === '=') {
        e.preventDefault();
        zoomAroundScreenPoint(cam.targetZoom + 0.5, 0.5, 0.5);
      } else if (key === '-' || key === '_') {
        e.preventDefault();
        zoomAroundScreenPoint(cam.targetZoom - 0.5, 0.5, 0.5);
      } else if (key === '0') {
        e.preventDefault();
        zoomAroundScreenPoint(1.0, 0.5, 0.5);
      } else if (cam.targetZoom > 1.02 && (key === 'arrowleft' || key === 'arrowright' || key === 'arrowup' || key === 'arrowdown')) {
        e.preventDefault();
        const panStep = 0.08 / cam.targetZoom;
        if (key === 'arrowleft') cam.targetCx -= panStep;
        else if (key === 'arrowright') cam.targetCx += panStep;
        else if (key === 'arrowup') cam.targetCy -= panStep;
        else if (key === 'arrowdown') cam.targetCy += panStep;
        clampCamTarget();
      } else if (key >= '1' && key <= String(SandArt.RECIPES.length)) {
        const idx = Number(key) - 1;
        selectRecipe(SandArt.RECIPES[idx].id);
      }
    });

    // Responsive high-DPI resize observer
    const resizeObserver = new ResizeObserver(() => {
      renderer.resize();
    });
    resizeObserver.observe(chamberEl);

    // ------------------------------------------------------------------------
    // Main 60 FPS Simulation, Spring Physics & Render Loop
    // ------------------------------------------------------------------------
    let lastTime = performance.now();

    function updateFramePhysics(dt) {
      // 1. Update 180° flip animation if active
      if (flip.active) {
        flip.elapsed += dt;
        const progress = clamp(flip.elapsed / flip.duration, 0, 1);
        const eased = easeInOutCubic(progress);
        flip.angleDeg = eased * 180;

        // Smoothly rotate internal gravity during flip so sand feels physically alive
        const rad = (flip.angleDeg * Math.PI) / 180;
        sim.gravX = Math.sin(rad);
        sim.gravY = Math.cos(rad);

        if (progress >= 1) {
          // Exact frame swap: rotate simulation 180° in-place & reset CSS rotation to 0°
          // Screen pixels are identical on this tick -> zero visual pop!
          sim.rotate180();
          sim.gravX = 0;
          sim.gravY = 1;
          flip.active = false;
          flip.angleDeg = 0;
          btnFlip.disabled = false;
        }
      }

      // 2. Spring-damped frame translation (stiff & responsive when grabbed, weighted bounce on drop)
      const stiffness = phys.isGrabbed ? 280 : 185;
      const damping = phys.isGrabbed ? 21 : 15;

      const axSpring = (phys.targetX - phys.x) * stiffness - phys.vx * damping;
      const aySpring = (phys.targetY - phys.y) * stiffness - phys.vy * damping;

      phys.prevVx = phys.vx;
      phys.prevVy = phys.vy;
      phys.vx += axSpring * dt;
      phys.vy += aySpring * dt;
      phys.x += phys.vx * dt;
      phys.y += phys.vy * dt;

      // Feed real Newtonian frame acceleration (-dv/dt) into the internal liquid, sand, and bubbles!
      const accelX = (phys.vx - phys.prevVx) / Math.max(dt, 0.008);
      const accelY = (phys.vy - phys.prevVy) / Math.max(dt, 0.008);
      const accelMag = Math.hypot(accelX, accelY);

      if (accelMag > 160) {
        // Negative sign = true inertial lag (yank frame right -> sand slams left!)
        sim.applyShakeImpulse(-accelX * 0.00052, -accelY * 0.00052);
      }

      // 3. Spring-damped desk lift (scale up when grabbed, micro-bounce upon landing!)
      const flipLiftBonus = flip.active ? Math.sin((flip.angleDeg * Math.PI) / 180) * 0.85 : 0;
      const targetLift = (phys.isGrabbed ? 1 : 0) + flipLiftBonus;
      const liftForce = (targetLift - phys.lift) * 210 - phys.liftVel * 17;
      phys.liftVel += liftForce * dt;
      phys.lift += phys.liftVel * dt;

      // 4. Subtle velocity-driven 3D tilt during shaking
      const targetTiltY = clamp(phys.vx * 0.011, -9, 9);
      const targetTiltX = clamp(-phys.vy * 0.011, -7, 7);
      const targetTiltZ = clamp(phys.vx * 0.0045, -4.5, 4.5);
      phys.tiltY += (targetTiltY - phys.tiltY) * 0.18;
      phys.tiltX += (targetTiltX - phys.tiltX) * 0.18;
      phys.tiltZ += (targetTiltZ - phys.tiltZ) * 0.18;

      if (phys.isGrabbed) {
        renderer.setLightShift(clamp(phys.tiltY / 6, -1.2, 1.2), clamp(phys.tiltX / 6, -1.2, 1.2));
      }

      // 5. Apply smooth GPU-accelerated transform & dynamic desk shadow elevation
      const scale = 1 + phys.lift * 0.042;
      const rotateZ = flip.angleDeg + phys.tiltZ;

      frameEl.style.transform =
        `translate3d(${phys.x.toFixed(2)}px, ${phys.y.toFixed(2)}px, 0) ` +
        `scale(${scale.toFixed(4)}) ` +
        `rotateX(${phys.tiltX.toFixed(2)}deg) ` +
        `rotateY(${phys.tiltY.toFixed(2)}deg) ` +
        `rotateZ(${rotateZ.toFixed(2)}deg)`;

      const liftClamped = Math.max(-0.15, phys.lift);
      const shadowY = 24 + liftClamped * 34;
      const shadowBlur = 54 + liftClamped * 42;
      const shadowOpacity = clamp(0.64 - liftClamped * 0.14, 0.36, 0.72);
      frameEl.style.setProperty('--shadow-y', `${shadowY.toFixed(1)}px`);
      frameEl.style.setProperty('--shadow-blur', `${shadowBlur.toFixed(1)}px`);
      frameEl.style.setProperty('--shadow-opacity', shadowOpacity.toFixed(2));

      // Smooth macro zoom camera interpolation
      const camLerp = 1 - Math.exp(-dt * 14);
      cam.zoom += (cam.targetZoom - cam.zoom) * camLerp;
      cam.cx += (cam.targetCx - cam.cx) * camLerp;
      cam.cy += (cam.targetCy - cam.cy) * camLerp;
      if (Math.abs(cam.zoom - 1.0) < 0.002 && cam.targetZoom === 1.0) {
        cam.zoom = 1.0;
        cam.cx = 0.5;
        cam.cy = 0.5;
      }
      renderer.setCamera(cam.zoom, cam.cx, cam.cy);

      // Live gesture pill highlight feedback
      if (stir.activeTimer > 0) {
        stir.activeTimer = Math.max(0, stir.activeTimer - dt);
        hintStirEl.classList.toggle('is-active', stir.activeTimer > 0 && !phys.isGrabbed);
      }
      if (cam.hintTimer > 0) {
        cam.hintTimer = Math.max(0, cam.hintTimer - dt);
      }
      hintZoomEl.classList.toggle('is-active', cam.hintTimer > 0 || cam.targetZoom > 1.02);
    }

    function loop(now) {
      const dt = Math.min((now - lastTime) / 1000, 0.033);
      lastTime = now;

      updateFramePhysics(dt);
      sim.step(dt);
      renderer.render(dt);

      requestAnimationFrame(loop);
    }

    requestAnimationFrame(loop);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
