/** Local progressive disclosure of Pi-loaded skill sections; no routing model call. */
export function relevantSkillInstructions(body: string, question: string, evidence: string, toolsAvailable = false): string {
  const text = `${question}\n${evidence}`;
  const rules: Record<string, RegExp> = {
    Aggregation: /\b(?:count|number|how many|sum|total|avg|average|each|per|group)\b|多少|数量|总|平均|每/iu,
    Ratios: /\b(?:percentage|percent|ratio|proportion|fraction)\b|%|比例|百分|占比/iu,
    Negation: /\b(?:not|no|without|never|except|lack|cannot)\b|没有|不含|不能|除外/iu,
    Ordering: /\b(?:order|rank|top|highest|lowest|most|least|maximum|minimum|champion|last)\b|排名|最高|最低|最多|最少|排序/iu,
    Dates: /\b(?:date|time|year|month|day|duration|faster|slower|january|february|march|april|may|june|july|august|september|october|november|december)\b|日期|时间|年份|月份|时长/iu,
  };
  const content = body.replace(/^---[\s\S]*?---\s*/u, "").trim();
  return content.split(/(?=^## )/mu).filter((section) => {
    const heading = section.match(/^## (.+)/u)?.[1]?.trim();
    if (heading === "Tool policy" || heading === "Repair") return toolsAvailable;
    return !heading || !rules[heading] || rules[heading]!.test(text);
  }).map((section) => section.replace(/^## [^\n]+\n/u, "").trim()).filter(Boolean).join("\n");
}
