export function reportingMonths(from: string, to = from): string[] {
  if (![from, to].every(m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m)) || to < from) return [];
  const months: string[] = [];
  let year = Number(from.slice(0, 4)), month = Number(from.slice(5));
  while (`${year.toString().padStart(4, "0")}-${String(month).padStart(2, "0")}` <= to) {
    months.push(`${year.toString().padStart(4, "0")}-${String(month).padStart(2, "0")}`);
    if (++month === 13) { month = 1; year++; }
  }
  return months;
}
export function reportingPeriod(from: string, to = from, cycle = "all", availableDates: readonly string[] = []) {
  if (!reportingMonths(from, to).length) return "Invalid month range";
  const label = (m: string) => `${new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" }).format(new Date(`${m}-01T00:00:00Z`))}'${m.slice(2, 4)}`;
  let flash = ({ first: "1st Flash", second: "2nd Flash", third: "3rd Flash" } as Record<string, string>)[cycle];
  if (cycle === "all") {
    // Name the included complete cycles in the last selected month's coverage.
    // Earlier full months, inactive sources and doctor filters must not decide it.
    const monthEnd = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5)), 0)).getUTCDate();
    const days = new Set(availableDates.filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date) && date.slice(0, 7) === to)
      .map(date => Number(date.slice(8))).filter(day => day >= 1 && day <= monthEnd));
    const cycles = [[1, 10, "1st"], [11, 20, "2nd"], [21, monthEnd, "3rd"]] as const;
    const included = cycles.filter(([start, end]) =>
      Array.from({ length: end - start + 1 }, (_, i) => start + i).every(day => days.has(day)));
    const coveredDays = included.reduce((sum, [start, end]) => sum + end - start + 1, 0);
    // Full calendar months need no suffix. Keep incomplete coverage unlabelled
    // rather than describing a partial cycle as a completed Flash.
    if (included.length > 0 && included.length < cycles.length && coveredDays === days.size)
      flash = `${included.map(([, , ordinal]) => ordinal).join(" and ")} Flash`;
  }
  return `${label(from)}${to === from ? "" : `–${label(to)}`}${flash ? ` ${flash}` : ""}`;
}
