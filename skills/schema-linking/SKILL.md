---
name: schema-linking
description: 将问题中的输出、条件和统计单位映射到真实 SQLite 字段，识别连接路径与易混字段。
---

## Core
Map each output and condition to an existing table and column. Respect types and exact identifiers; quote names containing spaces. Evidence supplies mappings and units, not nonexistent columns.

## Joins
Use real keys and bridge tables, not equal-looking IDs. Distinguish entities from events or measurements. Preserve the requested answer grain across one-to-many joins; avoid indiscriminate DISTINCT.

## Ambiguity
Match full meanings and types of related columns. Distinguish numeric measurements from textual categories, canonical names from translations, and requested events from incidental details.
