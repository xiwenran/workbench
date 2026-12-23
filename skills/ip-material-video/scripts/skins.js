/**
 * 自动派生文件 — 禁止手改！
 * 唯一真相源：assets/skins/skins.json
 * 更新命令：python3 scripts/sync_skins.py
 */
(function (global) {
  'use strict';

  const RAW = {
  "version": "4.0.0",
  "description": "IP 视频 10 套极净纯色无框皮肤（3 大视觉母型）与全局反网页味视觉契约唯一真相源",
  "archetypes": {
    "bento-soft": {
      "id": "bento-soft",
      "label": "苹果柔光圆角母型",
      "description": "极净纯浅色底面 + 60% 呼吸留白 + 单一高对比纯色重点词（零底雾渐变、零实线框、零胶囊）"
    },
    "dark-tech": {
      "id": "dark-tech",
      "label": "暗场聚光极客母型",
      "description": "极净纯深黑底面 + 60% 呼吸留白 + 单一高明度纯色重点词（零底雾渐变、零网格线、零实线框）"
    },
    "editorial-sharp": {
      "id": "editorial-sharp",
      "label": "硬核图纸报刊母型",
      "description": "纯净暖纸底面 + 锐利纯色反白贴条（零彩虹渐变、零胶囊）"
    }
  },
  "gradientPresets": {},
  "craftTokens": {
    "titleFontPrimary": "DouyinSansBold",
    "titleFontFile": "assets/fonts/DouyinSansBold.ttf",
    "bodyFont": "\"PingFang SC\", -apple-system, BlinkMacSystemFont, \"Helvetica Neue\", sans-serif",
    "titleToBodyGapRatio": 0.75,
    "bentoCornerRatio": 0.18,
    "bentoGapX": 16,
    "bentoGapY": 24,
    "bodyLineHeightMedium": 1.8,
    "bodyLineHeightLight": 1.5,
    "minFillRatioPortrait": 0.62,
    "maxFillRatioPortrait": 0.86,
    "forbidCurvedBorderLeft": true,
    "forbidEyebrowLabel": true,
    "forbidCoverGradient": true,
    "forbidCoverSubtitleBar": true,
    "forbidCoverMascot": true,
    "allowGradientsInStage": false,
    "allowPillBadges": false,
    "allowSolidBordersInCustom": false,
    "maxCustomVisibleChars": 38,
    "forbiddenDocPhrases": [
      "7 行苹果",
      "多色渐变预设",
      "胶囊最多 1 镜",
      "border-radius: 999px",
      "border-radius:999px",
      "五池（唯一现役入口）"
    ]
  },
  "recommendedSkins": [
    "obsidian-amber",
    "bright-blue",
    "mono-minimal",
    "cyber-bento",
    "warm-cream",
    "alert-red",
    "blueprint-ink",
    "coral-pop",
    "soft-violet",
    "paper-brutalist"
  ],
  "skins": {
    "bright-blue": {
      "id": "bright-blue",
      "label": "清爽宝蓝",
      "archetype": "bento-soft",
      "mode": "light",
      "tier": "recommended",
      "ground": "#F6F8FC",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#EDF1F8",
      "surfaceTint": "rgba(22, 93, 255, 0.08)",
      "ink": "#141824",
      "inkSub": "#4A576B",
      "inkMute": "#5D6B80",
      "solidAccent": "#165DFF",
      "accentSoft": "rgba(22, 93, 255, 0.14)",
      "accentGlow": "rgba(22, 93, 255, 0.26)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-color",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "cyber-bento",
      "shadow": "0 24px 56px rgba(15, 23, 42, 0.06)",
      "subBg": "rgba(17, 20, 26, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#165DFF",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#161C29",
      "sfxProfile": {
        "id": "glass-clean",
        "label": "清透玻璃",
        "timbre": "glass",
        "pitchMul": 1.04,
        "brightness": 0.72,
        "noiseMix": 0.22,
        "decayMul": 0.95
      }
    },
    "warm-cream": {
      "id": "warm-cream",
      "label": "暖奶油焦糖",
      "archetype": "bento-soft",
      "mode": "light",
      "tier": "recommended",
      "ground": "#FBF8F3",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#F3ECE2",
      "surfaceTint": "rgba(217, 83, 30, 0.09)",
      "ink": "#1F1A17",
      "inkSub": "#594B42",
      "inkMute": "#706056",
      "solidAccent": "#D9531E",
      "accentSoft": "rgba(217, 83, 30, 0.16)",
      "accentGlow": "rgba(217, 83, 30, 0.26)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-color",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "obsidian-amber",
      "shadow": "0 24px 56px rgba(15, 23, 42, 0.06)",
      "subBg": "rgba(31, 26, 23, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#D9531E",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#231C18",
      "sfxProfile": {
        "id": "warm-paper",
        "label": "暖纸实体",
        "timbre": "warm",
        "pitchMul": 0.9,
        "brightness": 0.42,
        "noiseMix": 0.34,
        "decayMul": 1.08
      }
    },
    "alert-red": {
      "id": "alert-red",
      "label": "警示朱红",
      "archetype": "bento-soft",
      "mode": "light",
      "tier": "recommended",
      "ground": "#FAFAFB",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#F1F1F4",
      "surfaceTint": "rgba(225, 29, 72, 0.08)",
      "ink": "#18181B",
      "inkSub": "#52525B",
      "inkMute": "#686872",
      "solidAccent": "#E11D48",
      "accentSoft": "rgba(225, 29, 72, 0.15)",
      "accentGlow": "rgba(225, 29, 72, 0.28)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-color",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "obsidian-amber",
      "shadow": "0 24px 56px rgba(15, 23, 42, 0.06)",
      "subBg": "rgba(24, 24, 27, 0.92)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#E11D48",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#1B1D23",
      "sfxProfile": {
        "id": "crisp-snap",
        "label": "锐利机械",
        "timbre": "crisp",
        "pitchMul": 1.06,
        "brightness": 0.8,
        "noiseMix": 0.32,
        "decayMul": 0.82
      }
    },
    "soft-violet": {
      "id": "soft-violet",
      "label": "科技浅雾紫",
      "archetype": "bento-soft",
      "mode": "light",
      "tier": "recommended",
      "ground": "#F8F7FC",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#EFEBF9",
      "surfaceTint": "rgba(109, 40, 217, 0.08)",
      "ink": "#1A1625",
      "inkSub": "#564D6E",
      "inkMute": "#6B6185",
      "solidAccent": "#6D28D9",
      "accentSoft": "rgba(109, 40, 217, 0.16)",
      "accentGlow": "rgba(109, 40, 217, 0.28)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-color",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "cyber-bento",
      "shadow": "0 24px 56px rgba(15, 23, 42, 0.06)",
      "subBg": "rgba(26, 22, 37, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#6D28D9",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#1C1829",
      "sfxProfile": {
        "id": "velvet-lo",
        "label": "丝绒电钢",
        "timbre": "velvet",
        "pitchMul": 0.94,
        "brightness": 0.52,
        "noiseMix": 0.18,
        "decayMul": 1.18
      }
    },
    "coral-pop": {
      "id": "coral-pop",
      "label": "活力珊瑚橘粉",
      "archetype": "bento-soft",
      "mode": "light",
      "tier": "recommended",
      "ground": "#FFF9F7",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#F7ECE8",
      "surfaceTint": "rgba(232, 76, 61, 0.08)",
      "ink": "#1E1B1A",
      "inkSub": "#5E524D",
      "inkMute": "#72655F",
      "solidAccent": "#E84C3D",
      "accentSoft": "rgba(232, 76, 61, 0.15)",
      "accentGlow": "rgba(232, 76, 61, 0.28)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-color",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "obsidian-amber",
      "shadow": "0 24px 56px rgba(15, 23, 42, 0.06)",
      "subBg": "rgba(30, 27, 26, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#E84C3D",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#231D1B",
      "sfxProfile": {
        "id": "pop-bounce",
        "label": "轻快弹跳",
        "timbre": "pop",
        "pitchMul": 1.12,
        "brightness": 0.76,
        "noiseMix": 0.2,
        "decayMul": 0.9
      }
    },
    "mono-minimal": {
      "id": "mono-minimal",
      "label": "极简纯黑白",
      "archetype": "bento-soft",
      "mode": "light",
      "tier": "recommended",
      "ground": "#F5F5F7",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#EAEAEF",
      "surfaceTint": "rgba(29, 29, 31, 0.06)",
      "ink": "#1D1D1F",
      "inkSub": "#515156",
      "inkMute": "#69696E",
      "solidAccent": "#1D1D1F",
      "accentSoft": "rgba(29, 29, 31, 0.10)",
      "accentGlow": "rgba(29, 29, 31, 0.18)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-color",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "cyber-bento",
      "shadow": "0 24px 56px rgba(15, 23, 42, 0.06)",
      "subBg": "rgba(29, 29, 31, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "PingFang",
      "annotationsDefault": false,
      "mascotBubbleBg": "#1D1D1F",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#1D1D1F",
      "sfxProfile": {
        "id": "wood-minimal",
        "label": "极简木质",
        "timbre": "wood",
        "pitchMul": 0.96,
        "brightness": 0.48,
        "noiseMix": 0.16,
        "decayMul": 0.88
      }
    },
    "cyber-bento": {
      "id": "cyber-bento",
      "label": "轻赛博仪表盘",
      "archetype": "dark-tech",
      "mode": "dark",
      "tier": "recommended",
      "ground": "#161B22",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#1F2733",
      "surfaceSoft": "rgba(255, 255, 255, 0.07)",
      "surfaceTint": "rgba(45, 212, 191, 0.12)",
      "ink": "#F1F5F9",
      "inkSub": "#A3B3C6",
      "inkMute": "#8797AB",
      "solidAccent": "#2DD4BF",
      "accentSoft": "rgba(45, 212, 191, 0.16)",
      "accentGlow": "rgba(45, 212, 191, 0.32)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-color",
      "radiusScale": 0.72,
      "defaultElevation": "default",
      "invertSkin": "mono-minimal",
      "shadow": "0 28px 68px rgba(0, 0, 0, 0.52)",
      "subBg": "rgba(12, 17, 24, 0.92)",
      "subText": "#F1F5F9",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#0F766E",
      "mascotBubbleText": "#F0FDFA",
      "propDarkSurface": "#11161D",
      "sfxProfile": {
        "id": "cyber-fm",
        "label": "赛博合成",
        "timbre": "cyber",
        "pitchMul": 1.0,
        "brightness": 0.84,
        "noiseMix": 0.28,
        "decayMul": 0.92
      }
    },
    "obsidian-amber": {
      "id": "obsidian-amber",
      "label": "黑曜琥珀暗场",
      "archetype": "dark-tech",
      "mode": "dark",
      "tier": "recommended",
      "ground": "#0A0B0E",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#13161E",
      "surfaceSoft": "rgba(255, 255, 255, 0.075)",
      "surfaceTint": "rgba(245, 158, 11, 0.12)",
      "ink": "#F8FAFC",
      "inkSub": "#B8C4D4",
      "inkMute": "#8E9CB0",
      "solidAccent": "#F59E0B",
      "accentSoft": "rgba(245, 158, 11, 0.16)",
      "accentGlow": "rgba(245, 158, 11, 0.34)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-color",
      "radiusScale": 0.55,
      "defaultElevation": "default",
      "defaultSubtitleStyle": "cinema",
      "invertSkin": "mono-minimal",
      "shadow": "0 28px 68px rgba(0, 0, 0, 0.52)",
      "subBg": "rgba(11, 13, 17, 0.92)",
      "subText": "#F8FAFC",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#D97706",
      "mascotBubbleText": "#FFFBEB",
      "propDarkSurface": "#090B0E",
      "sfxProfile": {
        "id": "obsidian-crisp",
        "label": "黑曜机械",
        "timbre": "crisp",
        "pitchMul": 0.98,
        "brightness": 0.78,
        "noiseMix": 0.28,
        "decayMul": 0.86
      }
    },
    "blueprint-ink": {
      "id": "blueprint-ink",
      "label": "工程蓝图墨线",
      "archetype": "editorial-sharp",
      "mode": "light",
      "tier": "recommended",
      "ground": "#EFECE6",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#E3DFD7",
      "surfaceTint": "rgba(15, 76, 129, 0.10)",
      "ink": "#141619",
      "inkSub": "#434952",
      "inkMute": "#5D646E",
      "solidAccent": "#0F4C81",
      "accentSoft": "rgba(15, 76, 129, 0.15)",
      "accentGlow": "rgba(15, 76, 129, 0.28)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-tape",
      "radiusScale": 0.18,
      "defaultElevation": "default",
      "invertSkin": "obsidian-amber",
      "shadow": "0 24px 56px rgba(15, 23, 42, 0.06)",
      "subBg": "rgba(20, 22, 25, 0.94)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "PingFang",
      "annotationsDefault": true,
      "mascotBubbleBg": "#0F4C81",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#14181F",
      "sfxProfile": {
        "id": "blueprint-snap",
        "label": "图纸清脆",
        "timbre": "crisp",
        "pitchMul": 1.03,
        "brightness": 0.74,
        "noiseMix": 0.26,
        "decayMul": 0.84
      }
    },
    "paper-brutalist": {
      "id": "paper-brutalist",
      "label": "报刊粗野社论",
      "archetype": "editorial-sharp",
      "mode": "light",
      "tier": "recommended",
      "ground": "#F3EFEA",
      "groundPattern": "none",
      "ambientGlow": "none",
      "surface": "#FCFBF9",
      "surfaceSoft": "#E5DFD5",
      "surfaceTint": "rgba(217, 56, 30, 0.10)",
      "ink": "#141413",
      "inkSub": "#4A453F",
      "inkMute": "#635D55",
      "solidAccent": "#D9381E",
      "accentSoft": "rgba(217, 56, 30, 0.15)",
      "accentGlow": "rgba(217, 56, 30, 0.28)",
      "videoGradient": null,
      "defaultGradientPreset": null,
      "highlightStyle": "solid-tape",
      "radiusScale": 0.14,
      "defaultElevation": "default",
      "invertSkin": "obsidian-amber",
      "shadow": "0 24px 56px rgba(15, 23, 42, 0.06)",
      "subBg": "rgba(20, 20, 19, 0.94)",
      "subText": "#FCFBF9",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "EditorialSerif",
      "annotationsDefault": true,
      "mascotBubbleBg": "#D9381E",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#161514",
      "sfxProfile": {
        "id": "press-wood",
        "label": "活字印章",
        "timbre": "wood",
        "pitchMul": 0.92,
        "brightness": 0.5,
        "noiseMix": 0.22,
        "decayMul": 0.9
      }
    }
  }
};

  function defaultSkinId() {
    return (Array.isArray(RAW.recommendedSkins) && RAW.recommendedSkins[0]) || 'warm-cream';
  }

  function getSkin(skinId) {
    if (skinId && RAW.skins[skinId]) return RAW.skins[skinId];
    return RAW.skins[defaultSkinId()] || RAW.skins['warm-cream'];
  }

  function getGradientPreset(presetId) {
    const map = RAW.gradientPresets || {};
    if (presetId && map[presetId]) return map[presetId];
    return null;
  }

  function resolveSkinForBeat(beatTheme, planSkin, gradientPreset) {
    let resolved = null;
    const base = (planSkin && RAW.skins[planSkin]) ? RAW.skins[planSkin] : getSkin(null);
    if (beatTheme && RAW.skins[beatTheme]) {
      resolved = RAW.skins[beatTheme];
    } else if (beatTheme === 'dark' && base.mode === 'light') {
      const target = (base.invertSkin && RAW.skins[base.invertSkin]) || RAW.skins['cyber-bento'];
      if (base.archetype === 'editorial-sharp') {
        resolved = Object.assign({}, target, {
          archetype: 'editorial-sharp',
          radiusScale: base.radiusScale,
          highlightStyle: 'solid-tape',
          titleFont: base.titleFont,
          solidAccent: base.solidAccent === '#1D1D1F' ? '#F59E0B' : base.solidAccent,
          cardBorder: 'none',
          shadow: '5px 5px 0px rgba(0, 0, 0, 0.72)',
          ambientGlow: 'none',
        });
      } else {
        resolved = target;
      }
    } else if (beatTheme === 'light' && base.mode === 'dark') {
      const target = (base.invertSkin && RAW.skins[base.invertSkin]) || RAW.skins['mono-minimal'];
      resolved = target;
    } else {
      resolved = base;
    }

    if (resolved && resolved.highlightStyle === 'solid-tape') {
      return Object.assign({}, resolved);
    }
    const gp = getGradientPreset(gradientPreset);
    if (gp && gp.css) {
      return Object.assign({}, resolved, { videoGradient: gp.css, activeGradientPreset: gp.id });
    }
    return resolved;
  }

  function isValidSkin(skinId) {
    return Boolean(skinId && RAW.skins[skinId]);
  }

  function getTitleFontFamily(skin) {
    const s = typeof skin === 'string' ? getSkin(skin) : (skin || getSkin(null));
    if (s.titleFont === 'EditorialSerif') {
      return "'Songti SC', 'STSong', 'Noto Serif CJK SC', 'PingFang SC', serif";
    }
    if (s.titleFont === 'DouyinSans') {
      return "'DouyinSans', 'PingFang SC', -apple-system, BlinkMacSystemFont, sans-serif";
    }
    return "'PingFang SC', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif";
  }

  const api = {
    VERSION: RAW.version,
    ARCHETYPES: RAW.archetypes || {},
    CRAFT_TOKENS: RAW.craftTokens,
    GRADIENT_PRESETS: RAW.gradientPresets || {},
    RECOMMENDED_SKINS: RAW.recommendedSkins,
    SKINS: RAW.skins,
    getSkin,
    getGradientPreset,
    resolveSkinForBeat,
    isValidSkin,
    getTitleFontFamily,
  };

  if (global) global.IPVideoSkins = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
