/**
 * 自动派生文件 — 禁止手改！
 * 唯一真相源：assets/skins/skins.json
 * 更新命令：python3 scripts/sync_skins.py
 */
(function (global) {
  'use strict';

  const RAW = {
  "version": "2.1.0",
  "description": "IP 视频 7 套皮肤与 7 行苹果原厂多色渐变预设唯一真相源（封面严守 solidAccent 纯色禁渐变；正片底色与卡片极简少色，标题重点字与超大 KPI 支持 7 行苹果多色渐变预设）",
  "gradientPresets": {
    "high-energy": {
      "id": "high-energy",
      "label": "高能猛进",
      "colors": [
        "#F06620",
        "#EEB355",
        "#164BC5",
        "#7BAED1"
      ],
      "css": "linear-gradient(100deg, #F06620 0%, #EEB355 34%, #164BC5 70%, #7BAED1 100%)"
    },
    "vivid-chroma": {
      "id": "vivid-chroma",
      "label": "神通妙彩",
      "colors": [
        "#A07AC7",
        "#8580C7",
        "#7189BC",
        "#659955"
      ],
      "css": "linear-gradient(100deg, #A07AC7 0%, #8580C7 34%, #7189BC 68%, #659955 100%)"
    },
    "cool-breeze": {
      "id": "cool-breeze",
      "label": "超拉风",
      "colors": [
        "#024F97",
        "#1D6EB6"
      ],
      "css": "linear-gradient(180deg, #024F97 0%, #1D6EB6 100%)"
    },
    "ultra-thin": {
      "id": "ultra-thin",
      "label": "极致轻薄",
      "colors": [
        "#4E5D68",
        "#647582",
        "#929FAB"
      ],
      "css": "linear-gradient(180deg, #4E5D68 0%, #647582 55%, #929FAB 100%)"
    },
    "hey-siri": {
      "id": "hey-siri",
      "label": "嘿 Siri",
      "colors": [
        "#FD9F59",
        "#F487A3",
        "#C488C8",
        "#81C4FD"
      ],
      "css": "linear-gradient(100deg, #FD9F59 0%, #F487A3 34%, #C488C8 68%, #81C4FD 100%)"
    },
    "beauty-shot": {
      "id": "beauty-shot",
      "label": "美美写照",
      "colors": [
        "#8846AA",
        "#B93886"
      ],
      "css": "linear-gradient(180deg, #8846AA 0%, #B93886 100%)"
    },
    "focus-me": {
      "id": "focus-me",
      "label": "都来看我",
      "colors": [
        "#398FFE",
        "#7F50F3",
        "#E6529F",
        "#F66941"
      ],
      "css": "linear-gradient(100deg, #398FFE 0%, #7F50F3 34%, #E6529F 68%, #F66941 100%)"
    }
  },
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
    "forbidCoverMascot": true
  },
  "recommendedSkins": [
    "warm-cream",
    "mono-minimal",
    "cyber-bento",
    "coral-pop",
    "soft-violet",
    "alert-red",
    "bright-blue"
  ],
  "legacyCompatSkins": [
    "apple-light",
    "apple-dark"
  ],
  "skins": {
    "bright-blue": {
      "id": "bright-blue",
      "label": "清爽宝蓝",
      "mode": "light",
      "tier": "recommended",
      "ground": "#F6F8FC",
      "groundPattern": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#EDF1F8",
      "surfaceTint": "rgba(22, 93, 255, 0.08)",
      "ink": "#141824",
      "inkSub": "#526075",
      "inkMute": "#7C8AA0",
      "solidAccent": "#165DFF",
      "accentSoft": "rgba(22, 93, 255, 0.14)",
      "accentGlow": "rgba(22, 93, 255, 0.26)",
      "videoGradient": "linear-gradient(100deg, #398FFE 0%, #7F50F3 34%, #E6529F 68%, #F66941 100%)",
      "defaultGradientPreset": "focus-me",
      "shadow": "0 24px 60px rgba(15, 23, 42, 0.065), 0 4px 14px rgba(15, 23, 42, 0.03)",
      "subBg": "rgba(17, 20, 26, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#165DFF",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#161C29"
    },
    "warm-cream": {
      "id": "warm-cream",
      "label": "暖奶油焦糖",
      "mode": "light",
      "tier": "recommended",
      "ground": "#FBF8F3",
      "groundPattern": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#F3ECE2",
      "surfaceTint": "rgba(217, 83, 30, 0.09)",
      "ink": "#1F1A17",
      "inkSub": "#6E5E54",
      "inkMute": "#958479",
      "solidAccent": "#D9531E",
      "accentSoft": "rgba(217, 83, 30, 0.16)",
      "accentGlow": "rgba(217, 83, 30, 0.26)",
      "videoGradient": "linear-gradient(100deg, #F06620 0%, #EEB355 34%, #164BC5 70%, #7BAED1 100%)",
      "defaultGradientPreset": "high-energy",
      "shadow": "0 24px 58px rgba(31, 26, 23, 0.065), 0 4px 14px rgba(31, 26, 23, 0.03)",
      "subBg": "rgba(31, 26, 23, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#D9531E",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#231C18"
    },
    "alert-red": {
      "id": "alert-red",
      "label": "警示朱红",
      "mode": "light",
      "tier": "recommended",
      "ground": "#FAFAFB",
      "groundPattern": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#F1F1F4",
      "surfaceTint": "rgba(225, 29, 72, 0.08)",
      "ink": "#18181B",
      "inkSub": "#52525B",
      "inkMute": "#71717A",
      "solidAccent": "#E11D48",
      "accentSoft": "rgba(225, 29, 72, 0.15)",
      "accentGlow": "rgba(225, 29, 72, 0.28)",
      "videoGradient": "linear-gradient(100deg, #E11D48 0%, #F487A3 48%, #FD9F59 100%)",
      "defaultGradientPreset": "hey-siri",
      "shadow": "0 24px 60px rgba(24, 24, 27, 0.075), 0 4px 14px rgba(24, 24, 27, 0.03)",
      "subBg": "rgba(24, 24, 27, 0.92)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#E11D48",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#1B1D23"
    },
    "soft-violet": {
      "id": "soft-violet",
      "label": "科技浅雾紫",
      "mode": "light",
      "tier": "recommended",
      "ground": "#F8F7FC",
      "groundPattern": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#EFEBF9",
      "surfaceTint": "rgba(109, 40, 217, 0.08)",
      "ink": "#1A1625",
      "inkSub": "#5C5375",
      "inkMute": "#857C9E",
      "solidAccent": "#6D28D9",
      "accentSoft": "rgba(109, 40, 217, 0.16)",
      "accentGlow": "rgba(109, 40, 217, 0.28)",
      "videoGradient": "linear-gradient(100deg, #A07AC7 0%, #8580C7 34%, #7189BC 68%, #659955 100%)",
      "defaultGradientPreset": "vivid-chroma",
      "shadow": "0 24px 60px rgba(26, 22, 37, 0.065), 0 4px 14px rgba(26, 22, 37, 0.03)",
      "subBg": "rgba(26, 22, 37, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#6D28D9",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#1C1829"
    },
    "coral-pop": {
      "id": "coral-pop",
      "label": "活力珊瑚橘粉",
      "mode": "light",
      "tier": "recommended",
      "ground": "#FFF9F7",
      "groundPattern": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#F7ECE8",
      "surfaceTint": "rgba(232, 76, 61, 0.08)",
      "ink": "#1E1B1A",
      "inkSub": "#6E625D",
      "inkMute": "#948781",
      "solidAccent": "#E84C3D",
      "accentSoft": "rgba(232, 76, 61, 0.15)",
      "accentGlow": "rgba(232, 76, 61, 0.28)",
      "videoGradient": "linear-gradient(100deg, #FD9F59 0%, #F487A3 34%, #C488C8 68%, #81C4FD 100%)",
      "defaultGradientPreset": "hey-siri",
      "shadow": "0 24px 58px rgba(30, 27, 26, 0.065), 0 4px 14px rgba(30, 27, 26, 0.03)",
      "subBg": "rgba(30, 27, 26, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#E84C3D",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#231D1B"
    },
    "mono-minimal": {
      "id": "mono-minimal",
      "label": "极简纯黑白",
      "mode": "light",
      "tier": "recommended",
      "ground": "#F5F5F7",
      "groundPattern": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#EAEAEF",
      "surfaceTint": "rgba(29, 29, 31, 0.06)",
      "ink": "#1D1D1F",
      "inkSub": "#6E6E73",
      "inkMute": "#86868B",
      "solidAccent": "#1D1D1F",
      "accentSoft": "rgba(29, 29, 31, 0.10)",
      "accentGlow": "rgba(29, 29, 31, 0.18)",
      "videoGradient": "linear-gradient(100deg, #398FFE 0%, #7F50F3 34%, #E6529F 68%, #F66941 100%)",
      "defaultGradientPreset": "focus-me",
      "shadow": "0 22px 54px rgba(0, 0, 0, 0.055), 0 3px 10px rgba(0, 0, 0, 0.025)",
      "subBg": "rgba(29, 29, 31, 0.90)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "PingFang",
      "annotationsDefault": false,
      "mascotBubbleBg": "#1D1D1F",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#1D1D1F"
    },
    "cyber-bento": {
      "id": "cyber-bento",
      "label": "轻赛博仪表盘",
      "mode": "dark",
      "tier": "recommended",
      "ground": "#161B22",
      "groundPattern": "radial-gradient(rgba(45, 212, 191, 0.085) 1.2px, transparent 1.2px)",
      "groundPatternSize": "22px 22px",
      "surface": "#1F2733",
      "surfaceSoft": "rgba(255, 255, 255, 0.06)",
      "surfaceTint": "rgba(45, 212, 191, 0.12)",
      "ink": "#F1F5F9",
      "inkSub": "#94A3B8",
      "inkMute": "#64748B",
      "solidAccent": "#2DD4BF",
      "accentSoft": "rgba(45, 212, 191, 0.16)",
      "accentGlow": "rgba(45, 212, 191, 0.32)",
      "videoGradient": "linear-gradient(100deg, #398FFE 0%, #2DD4BF 48%, #A07AC7 100%)",
      "defaultGradientPreset": "vivid-chroma",
      "shadow": "0 26px 64px rgba(0, 0, 0, 0.36)",
      "subBg": "rgba(12, 17, 24, 0.92)",
      "subText": "#F1F5F9",
      "subBorder": "1px solid rgba(45, 212, 191, 0.28)",
      "topBar": null,
      "cardBorder": "1px solid rgba(45, 212, 191, 0.18)",
      "titleFont": "DouyinSans",
      "annotationsDefault": true,
      "mascotBubbleBg": "#0F766E",
      "mascotBubbleText": "#F0FDFA",
      "propDarkSurface": "#11161D"
    },
    "apple-light": {
      "id": "apple-light",
      "label": "苹果经典浅（历史兼容）",
      "mode": "light",
      "tier": "legacy",
      "ground": "#F5F6F8",
      "groundPattern": "none",
      "surface": "#FFFFFF",
      "surfaceSoft": "#EBEEF3",
      "surfaceTint": "#EEF2FF",
      "ink": "#0B0D12",
      "inkSub": "#525B6B",
      "inkMute": "#7B8596",
      "solidAccent": "#0071E3",
      "accentSoft": "rgba(0, 113, 227, 0.14)",
      "accentGlow": "rgba(0, 113, 227, 0.28)",
      "videoGradient": "linear-gradient(100deg, #024F97 0%, #0071E3 55%, #3B82F6 100%)",
      "shadow": "0 32px 80px rgba(15, 23, 42, 0.08), 0 4px 16px rgba(15, 23, 42, 0.04)",
      "subBg": "rgba(15, 17, 23, 0.86)",
      "subText": "#FFFFFF",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "none",
      "titleFont": "PingFang",
      "annotationsDefault": false,
      "mascotBubbleBg": "#0071E3",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#14171F"
    },
    "apple-dark": {
      "id": "apple-dark",
      "label": "苹果经典深（历史兼容）",
      "mode": "dark",
      "tier": "legacy",
      "ground": "#07080B",
      "groundPattern": "none",
      "surface": "#14171F",
      "surfaceSoft": "rgba(255, 255, 255, 0.08)",
      "surfaceTint": "rgba(255, 255, 255, 0.06)",
      "ink": "#F8FAFC",
      "inkSub": "#A1AAB8",
      "inkMute": "#6E7889",
      "solidAccent": "#0071E3",
      "accentSoft": "rgba(0, 113, 227, 0.18)",
      "accentGlow": "rgba(0, 113, 227, 0.34)",
      "videoGradient": "linear-gradient(100deg, #1D6EB6 0%, #3B82F6 55%, #93C5FD 100%)",
      "shadow": "0 40px 100px rgba(0, 0, 0, 0.65)",
      "subBg": "rgba(24, 27, 36, 0.86)",
      "subText": "#F8FAFC",
      "subBorder": "none",
      "topBar": null,
      "cardBorder": "1px solid rgba(255, 255, 255, 0.08)",
      "titleFont": "PingFang",
      "annotationsDefault": false,
      "mascotBubbleBg": "#0071E3",
      "mascotBubbleText": "#FFFFFF",
      "propDarkSurface": "#0E1016"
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
    if (beatTheme && RAW.skins[beatTheme]) resolved = RAW.skins[beatTheme];
    else if (planSkin && RAW.skins[planSkin]) {
      const base = RAW.skins[planSkin];
      if (beatTheme === 'dark' && base.mode === 'light') resolved = RAW.skins['cyber-bento'];
      else if (beatTheme === 'light' && base.mode === 'dark') resolved = RAW.skins['mono-minimal'];
      else resolved = base;
    } else {
      resolved = beatTheme === 'dark' ? RAW.skins['apple-dark'] : RAW.skins['apple-light'];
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
    if (s.titleFont === 'DouyinSans') {
      return "'DouyinSans', 'PingFang SC', -apple-system, BlinkMacSystemFont, sans-serif";
    }
    return "'PingFang SC', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif";
  }

  const api = {
    VERSION: RAW.version,
    CRAFT_TOKENS: RAW.craftTokens,
    GRADIENT_PRESETS: RAW.gradientPresets || {},
    RECOMMENDED_SKINS: RAW.recommendedSkins,
    LEGACY_COMPAT_SKINS: RAW.legacyCompatSkins,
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
