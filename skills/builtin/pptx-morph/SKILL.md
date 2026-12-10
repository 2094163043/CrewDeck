---
name: pptx-morph
description: 用 officecli 制作可编辑 PPTX，并按 Morph 转场规则设计页面元素
tags: [pptx, powerpoint, morph, transition, design]
---

# 可编辑 PPTX 与 Morph 转场

## 原则
- 交付物必须可编辑：文字用 textbox/shape，表格用原生 table，图表用原生 chart；不要整页贴图。
- Morph 的本质是“同一元素在相邻页之间移动”：元素身份稳定，动画才连贯。

## 页面基线
- 16:9（33.87 × 19.05 cm）；安全边距四周 ≥ 1.5cm。
- 正文 ≥ 18pt，标题 28~36pt，注释 ≥ 12pt；一页一个观点，正文不超过 6 行。
- 配色不超过 3 主色 + 1 强调色；同一层级字号、颜色全局一致。

## Morph 做法
1. `add file.pptx / --type slide --prop layout="Title Only" --prop title="..."` 建页。
2. 复制上一页（`dump` 单页后 `batch` 回放，或在 PowerPoint 内复制），保证元素同名同序。
3. 只改位置、大小、颜色、透明度；不要删了重建，也不要改元素类型。
4. 目标页设转场：
```bash
B=${HUB_OFFICECLI_BIN:-$(command -v officecli || echo "${HUB_APP_ROOT:-.}/bin/officecli")}
$B set deck.pptx /slide[2] --prop transition=morph
$B set deck.pptx /slide[2] --prop transition=morph-1200   # 1.2s，TYPE-DUR 写法
```
5. 元素命名保持一致（同一 shape id / 名称），跨页匹配率越高越顺滑。

## 检查
- `view deck.pptx outline` 核对页序与标题。
- `view deck.pptx issues` 查低对比度、图片拉伸、字段未求值。
- `view deck.pptx screenshot --grid 3` 一次看全部缩略图，检查溢出与对齐。
- 动画和转场不要叠加过多：一页一种主效果，Morph 页不再加飞入。
