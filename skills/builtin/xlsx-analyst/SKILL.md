---
name: xlsx-analyst
description: Excel 公式核算、图表制作与版面美化的 officecli 操作规范
tags: [xlsx, excel, formula, chart, formatting]
---

# Excel 公式、图表与版面

## 公式规则
- `--prop formula="SUM(B2:B13)"`，**不带前导 `=`**；写错会被当成文本。
- 跨表引用必须带工作表名：`Sheet2!A1`；区域用 `B2:B13`，不要整列 `B:B`。
- 输入与计算分离：原始数据一页，核算一页，结论页只引用核算结果。
- 关键指标至少两种口径交叉验证（如合计=分项之和、增长率反算）。
- 写完跑 `view issues --type formula`，确认无 `formula_not_evaluated` 或 `#REF!`。

## 常用命令
```bash
B=${HUB_OFFICECLI_BIN:-$(command -v officecli || echo "${HUB_APP_ROOT:-.}/bin/officecli")}
$B create book.xlsx --locale zh-CN
$B set book.xlsx /Sheet1/A1 --prop value="月份" --prop bold=true
$B set book.xlsx /Sheet1/B2 --prop value=1200 --prop numberformat="#,##0"
$B set book.xlsx /Sheet1/B14 --prop formula="SUM(B2:B13)" --prop numberformat="#,##0.00"
$B add book.xlsx /Sheet1 --type chart --prop chartType=column \
   --prop dataRange=Sheet1!B2:B13 --prop categories=Sheet1!A2:A13 --prop title="月度收入"
```

## 版面规范
- 表头：深色底加白字加粗，冻结首行；列宽按内容 8~30 字符，数字右对齐、文本左对齐。
- 金额千分位，比率用 `0.0%`，日期用 `yyyy-mm-dd`；同一列格式必须统一。
- 合计行加粗并加上边框；不要用合并单元格承载数据。
- 图表：一图一结论，标题写结论而非“图表 1”；去掉多余网格线，坐标轴从 0 起。
- 条件格式优先于手工填色（数据条/色阶），保证数据变化后仍然正确。
- 交付前 `view book.xlsx text` 抽查数值，`view issues` 清零，`view screenshot --range` 看版面。
