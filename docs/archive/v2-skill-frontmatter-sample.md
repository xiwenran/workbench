# V2 Skill Frontmatter Sample

## baoyu-cover-image

### YAML frontmatter

```yaml
---
name: baoyu-cover-image
description: Generates article cover images with 5 dimensions (type, palette, rendering, text, mood) combining 11 color palettes and 7 rendering styles. Supports cinematic (2.35:1), widescreen (16:9), and square (1:1) aspects. Use when user asks to "generate cover image", "create article cover", or "make cover".
version: 1.56.1
metadata:
  openclaw:
    homepage: https://github.com/JimLiu/baoyu-skills#baoyu-cover-image
---
```

### `references/` 目录结构

```text
auto-selection.md
base-prompt.md
compatibility.md
config
dimensions
palettes
renderings
style-presets.md
types.md
visual-elements.md
workflow

references/config:
first-time-setup.md
preferences-schema.md
watermark-guide.md

references/dimensions:
font.md
mood.md
text.md

references/palettes:
cool.md
dark.md
duotone.md
earth.md
elegant.md
macaron.md
mono.md
pastel.md
retro.md
vivid.md
warm.md

references/renderings:
chalk.md
digital.md
flat-vector.md
hand-drawn.md
painterly.md
pixel.md
screen-print.md

references/workflow:
confirm-options.md
prompt-template.md
reference-images.md
```

一句话说明：按“主维度 + 子维度目录”组织，`palettes/`、`renderings/` 和 `dimensions/` 分别承载颜色、渲染、文字/情绪/字体等可组合维度。

## baoyu-infographic

### YAML frontmatter

```yaml
---
name: baoyu-infographic
description: Generates professional infographics with 21 layout types and 21 visual styles. Analyzes content, recommends layout×style combinations, and generates publication-ready infographics. Use when user asks to create "infographic", "信息图", "visual summary", "可视化", or "高密度信息大图".
version: 1.56.1
metadata:
  openclaw:
    homepage: https://github.com/JimLiu/baoyu-skills#baoyu-infographic
---
```

### `references/` 目录结构

```text
analysis-framework.md
base-prompt.md
layouts
structured-content-template.md
styles

references/layouts:
bento-grid.md
binary-comparison.md
bridge.md
circular-flow.md
comic-strip.md
comparison-matrix.md
dashboard.md
dense-modules.md
funnel.md
hierarchical-layers.md
hub-spoke.md
iceberg.md
isometric-map.md
jigsaw.md
linear-progression.md
periodic-table.md
story-mountain.md
structural-breakdown.md
tree-branching.md
venn-diagram.md
winding-roadmap.md

references/styles:
aged-academia.md
bold-graphic.md
chalkboard.md
claymation.md
corporate-memphis.md
craft-handmade.md
cyberpunk-neon.md
hand-drawn-edu.md
ikea-manual.md
kawaii.md
knolling.md
lego-brick.md
morandi-journal.md
origami.md
pixel-art.md
pop-laboratory.md
retro-pop-grid.md
storybook-watercolor.md
subway-map.md
technical-schematic.md
ui-wireframe.md
```

一句话说明：它是标准的二维 catalog，`layouts/` 负责信息结构维度，`styles/` 负责视觉风格维度，其余 markdown 负责分析和拼装流程。

## baoyu-xhs-images

### YAML frontmatter

```yaml
---
name: baoyu-xhs-images
description: Generates Xiaohongshu (Little Red Book) image card series with 12 visual styles, 8 layouts, and 3 color palettes. Breaks content into 1-10 cartoon-style image cards optimized for XHS engagement. Use when user mentions "小红书图片", "XHS images", "RedNote infographics", "小红书种草", "小绿书", "微信图文", "微信贴图", or wants social media infographic series for Chinese platforms.
version: 1.56.1
metadata:
  openclaw:
    homepage: https://github.com/JimLiu/baoyu-skills#baoyu-xhs-images
---
```

### `references/` 目录结构

```text
config
elements
palettes
presets
style-presets.md
workflows

references/config:
first-time-setup.md
preferences-schema.md
watermark-guide.md

references/elements:
canvas.md
decorations.md
image-effects.md
typography.md

references/palettes:
macaron.md
neon.md
warm.md

references/presets:
bold.md
chalkboard.md
cute.md
fresh.md
minimal.md
notion.md
pop.md
retro.md
screen-print.md
sketch-notes.md
study-notes.md
warm.md

references/workflows:
analysis-framework.md
outline-template.md
prompt-assembly.md
```

一句话说明：它按“预设优先、元素补充”的方式组织，`presets/` 提供 style+layout 快捷组合，`elements/` 与 `palettes/` 再补局部维度和配色覆盖。

## baoyu-comic

### YAML frontmatter

```yaml
---
name: baoyu-comic
description: Knowledge comic creator supporting multiple art styles and tones. Creates original educational comics with detailed panel layouts and sequential image generation. Use when user asks to create "知识漫画", "教育漫画", "biography comic", "tutorial comic", or "Logicomix-style comic".
version: 1.56.1
metadata:
  openclaw:
    homepage: https://github.com/JimLiu/baoyu-skills#baoyu-comic
    requires:
      anyBins:
        - bun
        - npx
---
```

### `references/` 目录结构

```text
analysis-framework.md
art-styles
auto-selection.md
base-prompt.md
character-template.md
config
layouts
ohmsha-guide.md
partial-workflows.md
presets
storyboard-template.md
tones
workflow.md

references/art-styles:
chalk.md
ink-brush.md
ligne-claire.md
manga.md
minimalist.md
realistic.md

references/config:
first-time-setup.md
preferences-schema.md
watermark-guide.md

references/layouts:
cinematic.md
dense.md
four-panel.md
mixed.md
splash.md
standard.md
webtoon.md

references/presets:
concept-story.md
four-panel.md
ohmsha.md
shoujo.md
wuxia.md

references/tones:
action.md
dramatic.md
energetic.md
neutral.md
romantic.md
vintage.md
warm.md
```

一句话说明：它以“漫画生产流程”为主轴，把画风、基调、版式和 preset 维度拆成平行目录，再用 workflow 和 storyboard 模板把这些维度串起来。

## baoyu-article-illustrator

### YAML frontmatter

```yaml
---
name: baoyu-article-illustrator
description: Analyzes article structure, identifies positions requiring visual aids, generates illustrations with Type × Style × Palette three-dimension approach. Use when user asks to "illustrate article", "add images", "generate images for article", or "为文章配图".
version: 1.57.0
metadata:
  openclaw:
    homepage: https://github.com/JimLiu/baoyu-skills#baoyu-article-illustrator
---
```

### `references/` 目录结构

```text
config
palettes
prompt-construction.md
style-presets.md
styles
styles.md
usage.md
workflow.md

references/config:
first-time-setup.md
preferences-schema.md

references/palettes:
macaron.md
mono-ink.md
neon.md
warm.md

references/styles:
blueprint.md
chalkboard.md
editorial.md
elegant.md
fantasy-animation.md
flat-doodle.md
flat.md
ink-notes.md
intuition-machine.md
minimal.md
nature.md
notion.md
pixel-art.md
playful.md
retro.md
scientific.md
screen-print.md
sketch-notes.md
sketch.md
vector-illustration.md
vintage.md
warm.md
watercolor.md
```

一句话说明：它围绕 Type × Style × Palette 三维组织，`styles/` 和 `palettes/` 提供主维度素材，`workflow.md` 与 `prompt-construction.md` 负责把文章分析结果映射到这些维度。
