---
name: sql-verification
description: 在返回 SQL 前核查字段、过滤条件和统计口径，并用有限工具反馈解决具体不确定性。
---

## Core
Check field meanings, condition direction, joins and output grain. Compilation cannot prove semantics. Resolve conflicting hints against schema and actual values; retain all requested conditions.

## Tool policy
When tools are available, inspect values only to resolve an uncertain literal, encoding or column mapping. Execute a targeted query only when its result can resolve a specific doubt. Reuse successful feedback; do not repeatedly execute an unchanged query or request another model response just to restate SQL.

## Repair
Repair the reported defect without changing unrelated conditions or the statistical population. Keep working in the existing isolated Pi session. Never use reference SQL or reference results to repair an answer. Finish with the single read-only SQL query, without an explanation.
