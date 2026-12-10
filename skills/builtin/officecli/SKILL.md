---
name: officecli
description: 用 officecli 命令行读写 docx/pptx/xlsx 的路径模型、常用命令与安全交付流程
tags: [office, docx, pptx, xlsx, cli]
---

# officecli 文档操作

可执行文件优先使用环境变量 `HUB_OFFICECLI_BIN`、PATH 中的 `officecli` 或项目 `bin/officecli`。所有命令都支持 `--json`，脚本化时优先加。

## 基本模型
- 文档是一棵树，路径即定位：`/body/p[2]`（Word 段落）、`/Sheet1/A1`（单元格）、`/slide[3]/shape[2]`（幻灯片元素）。
- 命令族：`create` / `add` / `set` / `get` / `query` / `remove` / `move` / `swap`。
- 修改先落在常驻内存，**其他程序读取前必须 `save` 或 `close`**；空闲 2~10 秒也会自动落盘。

## 常用流程
```bash
B=${HUB_OFFICECLI_BIN:-$(command -v officecli || echo "${HUB_APP_ROOT:-.}/bin/officecli")}
$B create out.docx --locale zh-CN          # 建空文档，中文环境
$B add out.docx / --type markdown --prop src=report.md   # 整篇 Markdown 展开为原生元素
$B set out.docx /body/p[1] --prop align=center --prop bold=true
$B view out.docx text --max-lines 80       # 快速核对内容
$B view out.docx issues                    # 检查未求值域、公式、图片裁切
$B validate out.docx                       # OpenXML 结构校验
$B close out.docx                          # 落盘并释放文件
```

## 注意事项
- `add ... --type markdown` 是一次性展开，之后只能逐段编辑；内联多行用 `$'...'`，否则 `\n` 不会换行。
- `create` 不覆盖已有文件；重跑脚本先 `close`，再 `rm`，再 `create`。
- 批量改动用 `batch --commands '<JSON数组>'`，一次开关文档，比逐条命令快得多。
- 路径不确定先 `query` 或 `view outline`，不要凭猜测写索引。
- 校验顺序固定：`view text` 查内容 → `view issues` 查隐患 → `validate` 查结构。
