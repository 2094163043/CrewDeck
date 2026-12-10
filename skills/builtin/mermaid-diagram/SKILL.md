---
name: mermaid-diagram
description: 避免 Mermaid 语法错误的流程图与架构图编写规范，并嵌入 Word
tags: [mermaid, diagram, flowchart, architecture, docx]
---

# Mermaid 图表规范

## 先定图型
- 流程/分支：`flowchart TD`（纵向）或 `LR`（横向）。
- 系统架构：`flowchart LR` + `subgraph` 分层；时序用 `sequenceDiagram`，状态用 `stateDiagram-v2`。
- 一张图不超过 15 个节点、3 层嵌套；超了就拆图。

## 防错规则
- 节点 id 只用字母数字下划线：`A1[文本]`，不要 `订单-创建[文本]`。
- 标签含空格、括号、冒号、斜杠、引号时**必须加双引号**：`A["审核（人工）"]`。
- 换行用 `<br/>`，不要在标签里直接敲回车。
- `end` 不能作为节点 id（保留字），改用 `End` 或 `Done`。
- `subgraph` 必须成对闭合；连线不要跨越 subgraph 边界来回穿插。
- 箭头统一 `-->`，虚线 `-.->`，加文字 `-->|是|`；不要混用 `->`。
- 中文标点放在引号内没问题，但不要用 `；` 充当语句分隔符。

## 最小模板
```mermaid
flowchart TD
    A["开始"] --> B{"是否命中缓存"}
    B -->|是| C["返回缓存"]
    B -->|否| D["查询数据库"]
    D --> C
    C --> E["结束"]
```

## 嵌入 Word
```bash
B=${HUB_OFFICECLI_BIN:-$(command -v officecli || echo "${HUB_APP_ROOT:-.}/bin/officecli")}
$B add report.docx / --type diagram --prop src=flow.mmd --prop width=14cm
# 只要可编辑形状（子集）用 render=native；要全量语法保真用 render=image
```
- 图前加“如图 X 所示”，图下加图题；先 `view issues` 再 `view pdf` 抽查渲染。
