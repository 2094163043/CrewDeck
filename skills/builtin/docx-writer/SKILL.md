---
name: docx-writer
description: 中文 Word 报告排版规范，以及 officecli 与 Python 文档环境的分工用法
tags: [docx, word, report, typesetting, python-docx]
---

# Word 排版与报告写作

## 分工
```bash
B=${HUB_OFFICECLI_BIN:-$(command -v officecli || echo "${HUB_APP_ROOT:-.}/bin/officecli")}
```
- 结构、文字、表格、图片：用 `officecli`（见 officecli 技能），改完可立即预览。
- 精确控制样式、批量生成、页眉页脚/域、合并 PDF：用已安装 python-docx、openpyxl、matplotlib、pypdf、Pillow 的 Python 虚拟环境（如当前项目或专用文档 Python 环境）。
- 同一文件不要两个工具同时持有：python-docx 读写前先 `$B close`。

## 中文报告排版基线
- 正文：宋体/思源宋体 小四（12pt），行距 1.5 倍，首行缩进 2 字符；段前段后 0。
- 标题：一级 16~18pt 加粗居中，二级 14pt，三级 12pt 加粗；层级不超过 4 级。
- 页边距：上下 2.54cm、左右 3.17cm（Word 默认）或按模板；A4 纵向。
- 图表：图题在下、表题在上，连续编号（图 1、表 1），正文必须有“见图 X”引用。
- 页码从正文起编，封面与目录不编码；目录用 TOC 域生成，不手打。
- 禁止用空格或空行做对齐和分页；用段落缩进、表格和分页符。

## 推荐流程
1. 先写 Markdown 大纲，确认章节与图表清单。
2. `$B add file.docx / --type markdown --prop src=outline.md` 生成骨架。
3. 用 `set` 统一各级标题与正文样式；表格用 `--type table` 补齐表头。
4. 数据图先用 matplotlib 存 PNG（150~200 dpi），再 `$B add --type picture` 插入并设宽度。
5. `$B view issues` 清零后 `$B view pdf` 或 `$B view screenshot` 抽查版面。

## 常见坑
- 直接改 `raw` XML 前先 `$B dump` 备份，改完 `$B validate`。
- 中文字体要同时设 Latin 与 East Asian，否则数字和英文回退成 Calibri。
- 长表格跨页需重复表头（`header=true`），并允许行跨页断开。
- 交付前确认没有 `#OCLI_NOTEVAL!` 占位（域未求值）。
