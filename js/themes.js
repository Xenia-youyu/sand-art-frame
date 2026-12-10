/**
 * Sand Art Frame — Velvety Micro-Silica Multi-Layer Sand Recipes
 *
 * Tuned for ultra-fine powdery silica texture (low harsh grain noise, crisp velvety strata,
 * luminous light-scattering mist plumes, and delicate metallic mica sparkle).
 */
(function (global) {
  'use strict';

  const SandArt = (global.SandArt = global.SandArt || {});

  function hexToRgb(hex) {
    const clean = hex.replace('#', '');
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }

  const RECIPES = [
    {
      id: 'lilac-mist',
      name: '紫雾流金',
      enName: 'Lilac Mist & Gold',
      desc: '暮光深紫 · 丁香雾紫 · 凝脂月白 · 暖金细粉',
      swatches: ['#4a3159', '#9b7eb3', '#f2e8f5', '#e4ba7a'],
      liquidTop: '#0d0b12',
      liquidMid: '#181421',
      liquidBottom: '#241e30',
      ambientBg: '#0d0b11',
      ambientGlow: 'rgba(164, 126, 196, 0.16)',
      frameBorder: 'linear-gradient(145deg, #685c70 0%, #2a2430 38%, #16131a 72%, #544a5c 100%)',
      frameEdge: '#8f8099',
      frameInnerLip: '#0a080e',
      bubbleTint: 'rgba(240, 232, 250, 0.14)',
      bubbleRim: 'rgba(255, 250, 255, 0.72)',
      mistTint: [248, 243, 252],
      nightGlow: [214, 186, 242],
      layers: [
        // 0: Heaviest velvety plum-violet base sand
        { color: hexToRgb('#503661'), variance: 5, density: 1.55, weight: 0.28, shimmer: 0.0 },
        // 1: Dreamy lilac-lavender mid sand
        { color: hexToRgb('#a486bd'), variance: 6, density: 1.15, weight: 0.34, shimmer: 0.06 },
        // 2: Ultra-fine luminous cream-white silica (creates crisp silky strata & bright mist)
        { color: hexToRgb('#f3ebf7'), variance: 4, density: 0.80, weight: 0.26, shimmer: 0.14 },
        // 3: Delicate warm champagne-gold mica dust
        { color: hexToRgb('#e9be78'), variance: 7, density: 0.56, weight: 0.12, shimmer: 0.90 },
      ],
    },
    {
      id: 'deep-sea',
      name: '深海星河',
      enName: 'Deep Sea Galaxy',
      desc: '深海钴蓝 · 冰川天青 · 珍珠霜白 · 香槟金闪',
      swatches: ['#122b52', '#2f74c0', '#e6f1fa', '#ebd08c'],
      liquidTop: '#08101c',
      liquidMid: '#0e1f36',
      liquidBottom: '#163254',
      ambientBg: '#0b0f17',
      ambientGlow: 'rgba(56, 128, 214, 0.16)',
      frameBorder: 'linear-gradient(145deg, #4b5563 0%, #1f242c 35%, #12161c 70%, #3a424e 100%)',
      frameEdge: '#677487',
      frameInnerLip: '#090d14',
      bubbleTint: 'rgba(218, 238, 255, 0.14)',
      bubbleRim: 'rgba(235, 248, 255, 0.72)',
      mistTint: [236, 246, 255],
      nightGlow: [122, 198, 255],
      layers: [
        { color: hexToRgb('#132d57'), variance: 5, density: 1.55, weight: 0.29, shimmer: 0.0 },
        { color: hexToRgb('#347bc7'), variance: 6, density: 1.15, weight: 0.34, shimmer: 0.06 },
        { color: hexToRgb('#eaf3fb'), variance: 4, density: 0.80, weight: 0.26, shimmer: 0.14 },
        { color: hexToRgb('#f2d38a'), variance: 7, density: 0.56, weight: 0.11, shimmer: 0.92 },
      ],
    },
    {
      id: 'sunset-dunes',
      name: '落日熔金',
      enName: 'Sunset Dunes',
      desc: '焦糖赭石 · 琥珀赤沙 · 暖杏霜白 · 鎏金细粉',
      swatches: ['#4a2419', '#c45831', '#f7cbb2', '#f7dd9c'],
      liquidTop: '#140c0a',
      liquidMid: '#261510',
      liquidBottom: '#3e2118',
      ambientBg: '#130e0c',
      ambientGlow: 'rgba(224, 122, 68, 0.15)',
      frameBorder: 'linear-gradient(145deg, #8c6d46 0%, #3d2e1e 38%, #211810 72%, #755936 100%)',
      frameEdge: '#b89463',
      frameInnerLip: '#130c09',
      bubbleTint: 'rgba(255, 238, 222, 0.14)',
      bubbleRim: 'rgba(255, 244, 232, 0.70)',
      mistTint: [255, 244, 234],
      nightGlow: [245, 174, 118],
      layers: [
        { color: hexToRgb('#4e271b'), variance: 5, density: 1.55, weight: 0.28, shimmer: 0.0 },
        { color: hexToRgb('#c95c34'), variance: 6, density: 1.15, weight: 0.34, shimmer: 0.05 },
        { color: hexToRgb('#f8d5bf'), variance: 4, density: 0.80, weight: 0.26, shimmer: 0.12 },
        { color: hexToRgb('#fae2a4'), variance: 6, density: 0.56, weight: 0.12, shimmer: 0.94 },
      ],
    },
    {
      id: 'celadon-peaks',
      name: '青绿山水',
      enName: 'Celadon Peaks',
      desc: '松烟墨青 · 石绿翡翠 · 瓷白玉沙 · 淡金云母',
      swatches: ['#133029', '#358c73', '#dff2e7', '#efe0a8'],
      liquidTop: '#081311',
      liquidMid: '#102621',
      liquidBottom: '#1a3b34',
      ambientBg: '#0c1311',
      ambientGlow: 'rgba(66, 168, 134, 0.15)',
      frameBorder: 'linear-gradient(145deg, #5e5344 0%, #2a241d 38%, #171410 72%, #4c4235 100%)',
      frameEdge: '#857763',
      frameInnerLip: '#09100e',
      bubbleTint: 'rgba(225, 250, 240, 0.14)',
      bubbleRim: 'rgba(235, 255, 248, 0.70)',
      mistTint: [238, 252, 245],
      nightGlow: [126, 228, 194],
      layers: [
        { color: hexToRgb('#14332b'), variance: 5, density: 1.55, weight: 0.29, shimmer: 0.0 },
        { color: hexToRgb('#368f75'), variance: 6, density: 1.15, weight: 0.34, shimmer: 0.06 },
        { color: hexToRgb('#e4f5ec'), variance: 4, density: 0.80, weight: 0.26, shimmer: 0.14 },
        { color: hexToRgb('#f2e4ad'), variance: 6, density: 0.56, weight: 0.11, shimmer: 0.90 },
      ],
    },
    {
      id: 'midnight-aurora',
      name: '暗夜极光',
      enName: 'Midnight Aurora',
      desc: '黑曜石沙 · 极夜紫靛 · 极光青碧 · 碎钻月银',
      swatches: ['#171928', '#4a3a8a', '#63e3d2', '#f2fbff'],
      liquidTop: '#07080f',
      liquidMid: '#101222',
      liquidBottom: '#181e36',
      ambientBg: '#090a10',
      ambientGlow: 'rgba(84, 224, 206, 0.15)',
      frameBorder: 'linear-gradient(145deg, #3a3d47 0%, #181a20 40%, #0e1014 75%, #2e313a 100%)',
      frameEdge: '#565c6b',
      frameInnerLip: '#06070c',
      bubbleTint: 'rgba(215, 252, 250, 0.14)',
      bubbleRim: 'rgba(232, 255, 255, 0.72)',
      mistTint: [234, 252, 255],
      nightGlow: [110, 240, 226],
      layers: [
        { color: hexToRgb('#181b2b'), variance: 4, density: 1.58, weight: 0.29, shimmer: 0.03 },
        { color: hexToRgb('#4d3c90'), variance: 6, density: 1.15, weight: 0.32, shimmer: 0.10 },
        { color: hexToRgb('#6ee6d6'), variance: 6, density: 0.80, weight: 0.26, shimmer: 0.28 },
        { color: hexToRgb('#f4fcff'), variance: 4, density: 0.54, weight: 0.13, shimmer: 0.96 },
      ],
    },
  ];

  SandArt.RECIPES = RECIPES;
  SandArt.getRecipe = function (id) {
    return RECIPES.find((r) => r.id === id) || RECIPES[0];
  };
})(window);
