/**
 * 自动派生文件 — 禁止手改！
 * 唯一真相源：assets/skins/skins.json
 * 更新命令：python3 scripts/sync_skins.py
 */
(function (global) {
  'use strict';

  const RAW = {
  "version": "3.0.0",
  "description": "IP 视频 10 套皮肤（3 大视觉母型：bento-soft / dark-tech / editorial-sharp）与 7 行苹果原厂多色渐变预设唯一真相源",
  "archetypes": {
    "bento-soft": {
      "id": "bento-soft",
      "label": "苹果柔光圆角母型",
      "description": "浅色柔和底面 + 1px 微边纸艺柔影悬浮白卡 + 34-42px 大圆角 + 多色渐变重点词"
    },
    "dark-tech": {
      "id": "dark-tech",
      "label": "暗场聚光极客母型",
      "description": "深黑/深板岩微网格底 + 径向主聚光灯 + 金属细边深色浮层 + 光学辉光重点词 + 紧凑科技圆角"
    },
    "editorial-sharp": {
      "id": "editorial-sharp",
      "label": "硬核图纸报刊母型",
      "description": "工程纸/报刊暖灰底 + 5-8px 硬朗微圆角 + 1.5-2px 锐利墨线实框 + 硬偏移实影 + 实心反白贴条（禁彩虹渐变）"
    }
  },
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
    "obsidian-amber",
    "blueprint-ink",
    "paper-brutalist",
    "cyber-bento",
    "warm-cream",
    "mono-minimal",
    "coral-pop",
    "soft-violet",
    "alert-red",
    "bright-blue"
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
      "ambientGlow": "radial-gradient(960px 540px at 84% 8%, rgba(22, 93, 255, 0.075), transparent 70%)",
      "surface": "#FFFFFF",
      "surfaceSoft": "#EDF1F8",
      "surfaceTint": "rgba(22, 93, 255, 0.08)",
      "ink": "#141824",
      "inkSub": "#4A576B",
      "inkMute": "#5D6B80",
      "solidAccent": "#165DFF",
      "accentSoft": "rgba(22, 93, 255, 0.14)",
      "accentGlow": "rgba(22, 93, 255, 0.26)",
      "videoGradient": "linear-gradient(100deg, #398FFE 0%, #7F50F3 34%, #E6529F 68%, #F66941 100%)",
      "defaultGradientPreset": "focus-me",
      "highlightStyle": "gradient",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "cyber-bento",
      "shadow": "0 0 0 1px rgba(15, 23, 42, 0.065), 0 24px 60px rgba(15, 23, 42, 0.065), 0 4px 14px rgba(15, 23, 42, 0.03)",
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
      "ambientGlow": "radial-gradient(960px 540px at 16% 8%, rgba(217, 83, 30, 0.075), transparent 70%)",
      "surface": "#FFFFFF",
      "surfaceSoft": "#F3ECE2",
      "surfaceTint": "rgba(217, 83, 30, 0.09)",
      "ink": "#1F1A17",
      "inkSub": "#594B42",
      "inkMute": "#706056",
      "solidAccent": "#D9531E",
      "accentSoft": "rgba(217, 83, 30, 0.16)",
      "accentGlow": "rgba(217, 83, 30, 0.26)",
      "videoGradient": "linear-gradient(100deg, #F06620 0%, #EEB355 34%, #164BC5 70%, #7BAED1 100%)",
      "defaultGradientPreset": "high-energy",
      "highlightStyle": "gradient",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "obsidian-amber",
      "shadow": "0 0 0 1px rgba(15, 23, 42, 0.065), 0 24px 58px rgba(31, 26, 23, 0.065), 0 4px 14px rgba(31, 26, 23, 0.03)",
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
      "ambientGlow": "radial-gradient(960px 540px at 82% 10%, rgba(225, 29, 72, 0.07), transparent 70%)",
      "surface": "#FFFFFF",
      "surfaceSoft": "#F1F1F4",
      "surfaceTint": "rgba(225, 29, 72, 0.08)",
      "ink": "#18181B",
      "inkSub": "#52525B",
      "inkMute": "#686872",
      "solidAccent": "#E11D48",
      "accentSoft": "rgba(225, 29, 72, 0.15)",
      "accentGlow": "rgba(225, 29, 72, 0.28)",
      "videoGradient": "linear-gradient(100deg, #E11D48 0%, #F487A3 48%, #FD9F59 100%)",
      "defaultGradientPreset": "hey-siri",
      "highlightStyle": "gradient",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "obsidian-amber",
      "shadow": "0 0 0 1px rgba(15, 23, 42, 0.065), 0 24px 60px rgba(24, 24, 27, 0.075), 0 4px 14px rgba(24, 24, 27, 0.03)",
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
      "ambientGlow": "radial-gradient(960px 540px at 80% 10%, rgba(109, 40, 217, 0.075), transparent 70%)",
      "surface": "#FFFFFF",
      "surfaceSoft": "#EFEBF9",
      "surfaceTint": "rgba(109, 40, 217, 0.08)",
      "ink": "#1A1625",
      "inkSub": "#564D6E",
      "inkMute": "#6B6185",
      "solidAccent": "#6D28D9",
      "accentSoft": "rgba(109, 40, 217, 0.16)",
      "accentGlow": "rgba(109, 40, 217, 0.28)",
      "videoGradient": "linear-gradient(100deg, #A07AC7 0%, #8580C7 34%, #7189BC 68%, #659955 100%)",
      "defaultGradientPreset": "vivid-chroma",
      "highlightStyle": "gradient",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "cyber-bento",
      "shadow": "0 0 0 1px rgba(15, 23, 42, 0.065), 0 24px 60px rgba(26, 22, 37, 0.065), 0 4px 14px rgba(26, 22, 37, 0.03)",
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
      "ambientGlow": "radial-gradient(960px 540px at 18% 8%, rgba(232, 76, 61, 0.075), transparent 70%)",
      "surface": "#FFFFFF",
      "surfaceSoft": "#F7ECE8",
      "surfaceTint": "rgba(232, 76, 61, 0.08)",
      "ink": "#1E1B1A",
      "inkSub": "#5E524D",
      "inkMute": "#72655F",
      "solidAccent": "#E84C3D",
      "accentSoft": "rgba(232, 76, 61, 0.15)",
      "accentGlow": "rgba(232, 76, 61, 0.28)",
      "videoGradient": "linear-gradient(100deg, #FD9F59 0%, #F487A3 34%, #C488C8 68%, #81C4FD 100%)",
      "defaultGradientPreset": "hey-siri",
      "highlightStyle": "gradient",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "obsidian-amber",
      "shadow": "0 0 0 1px rgba(15, 23, 42, 0.065), 0 24px 58px rgba(30, 27, 26, 0.065), 0 4px 14px rgba(30, 27, 26, 0.03)",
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
      "videoGradient": "linear-gradient(100deg, #398FFE 0%, #7F50F3 34%, #E6529F 68%, #F66941 100%)",
      "defaultGradientPreset": "focus-me",
      "highlightStyle": "gradient",
      "radiusScale": 1.0,
      "defaultElevation": "paper",
      "invertSkin": "cyber-bento",
      "shadow": "0 0 0 1px rgba(15, 23, 42, 0.065), 0 22px 54px rgba(0, 0, 0, 0.055), 0 3px 10px rgba(0, 0, 0, 0.025)",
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
      "groundPattern": "radial-gradient(rgba(45, 212, 191, 0.085) 1.2px, transparent 1.2px)",
      "groundPatternSize": "22px 22px",
      "ambientGlow": "radial-gradient(940px 540px at 50% 14%, rgba(45, 212, 191, 0.13), transparent 72%)",
      "surface": "#1F2733",
      "surfaceSoft": "rgba(255, 255, 255, 0.07)",
      "surfaceTint": "rgba(45, 212, 191, 0.12)",
      "ink": "#F1F5F9",
      "inkSub": "#A3B3C6",
      "inkMute": "#8797AB",
      "solidAccent": "#2DD4BF",
      "accentSoft": "rgba(45, 212, 191, 0.16)",
      "accentGlow": "rgba(45, 212, 191, 0.32)",
      "videoGradient": "linear-gradient(100deg, #398FFE 0%, #2DD4BF 48%, #A07AC7 100%)",
      "defaultGradientPreset": "vivid-chroma",
      "highlightStyle": "neon-glow",
      "radiusScale": 0.72,
      "defaultElevation": "default",
      "invertSkin": "mono-minimal",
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
      "ground": "#0B0D11",
      "groundPattern": "linear-gradient(rgba(245, 158, 11, 0.045) 1px, transparent 1px), linear-gradient(90deg, rgba(245, 158, 11, 0.045) 1px, transparent 1px)",
      "groundPatternSize": "28px 28px",
      "ambientGlow": "radial-gradient(960px 560px at 50% 15%, rgba(245, 158, 11, 0.14), transparent 72%)",
      "surface": "#151922",
      "surfaceSoft": "rgba(255, 255, 255, 0.075)",
      "surfaceTint": "rgba(245, 158, 11, 0.12)",
      "ink": "#F8FAFC",
      "inkSub": "#B4C0D0",
      "inkMute": "#8896AA",
      "solidAccent": "#F59E0B",
      "accentSoft": "rgba(245, 158, 11, 0.16)",
      "accentGlow": "rgba(245, 158, 11, 0.34)",
      "videoGradient": "linear-gradient(100deg, #F59E0B 0%, #FBBF24 44%, #FB7185 100%)",
      "defaultGradientPreset": "high-energy",
      "highlightStyle": "neon-glow",
      "radiusScale": 0.55,
      "defaultElevation": "default",
      "defaultSubtitleStyle": "cinema",
      "invertSkin": "mono-minimal",
      "shadow": "0 30px 72px rgba(0, 0, 0, 0.52)",
      "subBg": "rgba(11, 13, 17, 0.92)",
      "subText": "#F8FAFC",
      "subBorder": "1px solid rgba(245, 158, 11, 0.30)",
      "topBar": null,
      "cardBorder": "1px solid rgba(245, 158, 11, 0.26)",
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
      "groundPattern": "linear-gradient(rgba(24, 24, 27, 0.055) 1px, transparent 1px), linear-gradient(90deg, rgba(24, 24, 27, 0.055) 1px, transparent 1px)",
      "groundPatternSize": "24px 24px",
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
      "videoGradient": "linear-gradient(100deg, #0F4C81 0%, #1D6EB6 100%)",
      "defaultGradientPreset": "cool-breeze",
      "highlightStyle": "solid-tape",
      "radiusScale": 0.18,
      "defaultElevation": "default",
      "invertSkin": "obsidian-amber",
      "shadow": "5px 5px 0px rgba(24, 24, 27, 0.90)",
      "subBg": "rgba(20, 22, 25, 0.94)",
      "subText": "#FFFFFF",
      "subBorder": "1.5px solid #18181B",
      "topBar": null,
      "cardBorder": "1.5px solid #18181B",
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
      "videoGradient": "linear-gradient(100deg, #D9381E 0%, #B91C1C 100%)",
      "defaultGradientPreset": "high-energy",
      "highlightStyle": "solid-tape",
      "radiusScale": 0.14,
      "defaultElevation": "default",
      "invertSkin": "obsidian-amber",
      "shadow": "6px 6px 0px #141413",
      "subBg": "rgba(20, 20, 19, 0.94)",
      "subText": "#FCFBF9",
      "subBorder": "2px solid #141413",
      "topBar": null,
      "cardBorder": "2px solid #141413",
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
          cardBorder: '1.5px solid rgba(248, 250, 252, 0.78)',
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
