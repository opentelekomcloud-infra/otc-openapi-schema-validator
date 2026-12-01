interface ExportDiagnostic {
  readonly ruleId?: unknown;
  readonly source?: unknown;
  readonly message?: unknown;
  readonly severity?: unknown;
  readonly ruleOutcome?: unknown;
}

export function isSkippedRule(diagnostic: ExportDiagnostic): boolean {
  return diagnostic.ruleOutcome === "skip";
}

export function extractRuleId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const patterns = [
    /\b([A-Z]{2,}[A-Z0-9]*(?:-[A-Z0-9]+)+)\b/i,
    /\bRule\s+([A-Z]{2,}[A-Z0-9]*(?:-[A-Z0-9]+)+)\b/i,
    /(\d+(?:\.\d+)+)\b/,
    /\bRule\s+(\d+(?:\.\d+)+)\b/i,
  ];
  let best: { value: string; index: number } | undefined;
  for (const pattern of patterns) {
    const match = pattern.exec(raw);
    if (match?.[1] && (best === undefined || match.index < best.index)) {
      best = { value: match[1], index: match.index };
    }
  }
  return best?.value;
}

export function diagnosticRuleId(diagnostic: ExportDiagnostic): string | undefined {
  return extractRuleId(diagnostic.ruleId) ?? extractRuleId(diagnostic.source) ??
    extractRuleId(diagnostic.message);
}

export function isDocumentError(diagnostic: ExportDiagnostic): boolean {
  return diagnostic.severity === "error" &&
    (diagnostic.source === "parser" || diagnostic.source === "version");
}

export function ruleOutcomeSummary(diagnostics: readonly ExportDiagnostic[]) {
  return {
    documentFailed: diagnostics.some(isDocumentError),
    skippedRuleIds: new Set(diagnostics.filter(isSkippedRule)
      .map(diagnosticRuleId).filter((id): id is string => id !== undefined)),
    failedRuleIds: new Set(diagnostics.filter((diagnostic) => !isDocumentError(diagnostic) && !isSkippedRule(diagnostic))
      .map(diagnosticRuleId).filter((id): id is string => id !== undefined)),
  };
}

export function apiValidationStatistics(
  diagnostics: readonly ExportDiagnostic[],
  automaticRules: readonly { id: string }[],
  manualRules: readonly { id: string }[],
) {
  const { documentFailed, failedRuleIds, skippedRuleIds } = ruleOutcomeSummary(diagnostics);
  let passed = 0;
  let failed = 0;
  let skipped = manualRules.length;
  for (const rule of automaticRules) {
    if (failedRuleIds.has(rule.id)) failed += 1;
    else if (documentFailed || skippedRuleIds.has(rule.id)) skipped += 1;
    else passed += 1;
  }
  const totalIssues = diagnostics.filter((diagnostic) => !isSkippedRule(diagnostic)).length;
  return {
    status: totalIssues > 0 ? "FAILED" : passed > 0 ? "PASSED" : "SKIPPED",
    total_rules: automaticRules.length + manualRules.length,
    passed_rules: passed,
    failed_rules: failed,
    skipped_rules: skipped,
    total_issues: totalIssues,
  };
}
