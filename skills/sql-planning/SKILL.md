---
name: sql-planning
description: 为聚合、比例、否定、排名和日期问题选择正确的统计总体与 SQLite 查询结构。
---

## Core
Apply all conditions and return requested columns. Prefer direct SQL; use subqueries for genuinely different aggregation levels or comparisons.

## Aggregation
Count the intended entities or measurements. COUNT(*) counts rows; COUNT(x) and AVG(x) exclude NULL. Avoid join inflation. Group by entity keys when equal names can represent different entities.

## Ratios
Define numerator and denominator before filtering; subgroup filters must not shrink the denominator. LEFT JOIN preserves unmatched entities; INNER JOIN excludes them. Use floating-point division, handle zero denominators, and honor stated units and rounding.

## Negation
Use NOT EXISTS for entity-level absence: one nonmatching child does not establish absence of matching children. Consider both endpoints for symmetric relationships.

## Ordering
Match ordering, count and tie requirements. Use HAVING for aggregate filters. Do not add intermediate sort columns to the requested output.

## Dates
Use stored date formats and interval boundaries. Convert duration units before arithmetic; distinguish total durations from incremental differences. Honor requested rounding.
