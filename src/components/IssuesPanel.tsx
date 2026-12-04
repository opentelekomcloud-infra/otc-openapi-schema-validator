"use client";

import React, { forwardRef, useEffect, useId, useImperativeHandle, useMemo, useRef, useState } from "react";
import type { Diagnostic } from "@codemirror/lint";
import { diagnosticRuleId } from "@/lib/export/ruleOutcomes";
import { sourceLineNumber } from "@/lib/openapi/sourceMap";
import { issueExclusionFor, sameIssueExclusion, type IssueExclusion } from "@/lib/linter/issueExclusions";
import { getSeverityLabel, severityToDiagnosticMap } from "@/utils/mapSeverity";
import { ScaleDialog, ScaleSearch, ScaleSelect } from "./ScaleControls";

export interface IssuesPanelHandle {
    reveal: (diagnostic: Diagnostic) => void;
}

type Props = {
    diagnostics: readonly Diagnostic[];
    content: string;
    isLinting: boolean;
    lintError: string | null;
    hasDocument: boolean;
    rulesSelected: number;
    onNavigate: (diagnostic: Diagnostic) => void;
    onConfigureRules: () => void;
    onMute?: (diagnostic: Diagnostic) => void;
    mutedCount?: number;
    onManageMuted?: () => void;
    mutedDiagnostics?: readonly Diagnostic[];
    mutedIssues?: readonly IssueExclusion[];
    onUnmute?: (exclusion: IssueExclusion) => void;
    onIssueReasonChange?: (exclusion: IssueExclusion, reason: string) => void;
    baselineUnavailable?: string | null;
    baselineChecking?: boolean;
    onRetryBaseline?: () => void;
};
const pageSize = 100;
const noDiagnostics: readonly Diagnostic[] = [];
const noExclusions: readonly IssueExclusion[] = [];
const severityOptions = ["all", "critical", "high", "medium", "low"].map((value) => ({
    value, label: value === "all" ? "All severities" : value[0].toUpperCase() + value.slice(1),
}));
const rank: Record<string, number> = { error: 3, warning: 2, info: 1, hint: 0 };

function renderMessage(message: string): React.ReactNode {
    return message.split(/(https?:\/\/[^\s<>"']+)/gi).map((part, index) => {
        if (!/^https?:\/\//i.test(part)) return part;
        const extraClosers = new Map<string, number>();
        for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
            extraClosers.set(close, part.split(close).length - part.split(open).length);
        }
        let end = part.length;
        while (end > 0) {
            const last = part[end - 1];
            const extra = extraClosers.get(last) ?? 0;
            if (!/[.,;:!?]/.test(last) && extra <= 0) break;
            if (extra > 0) extraClosers.set(last, extra - 1);
            end--;
        }
        const href = part.slice(0, end);
        return <React.Fragment key={index}>
            <a className="textAction" href={href} target="_blank" rel="noopener noreferrer"
                onClick={(event) => event.stopPropagation()}>{href}</a>
            {part.slice(href.length)}
        </React.Fragment>;
    });
}

const IssuesPanel = forwardRef<IssuesPanelHandle, Props>(function IssuesPanel({
    diagnostics: unmutedDiagnostics, content, isLinting, lintError, hasDocument, rulesSelected, onNavigate, onConfigureRules,
    onMute, mutedCount = 0, onManageMuted,
    mutedDiagnostics = noDiagnostics, mutedIssues = noExclusions, onUnmute, onIssueReasonChange,
    baselineUnavailable, baselineChecking = false, onRetryBaseline,
}, ref) {
    const [query, setQuery] = useState("");
    const [issueView, setIssueView] = useState("unmuted");
    const viewId = useId();
    const showingMuted = issueView === "muted";
    const diagnostics = showingMuted ? mutedDiagnostics : unmutedDiagnostics;
    const previousDiagnostics = useRef(diagnostics);
    const previousView = useRef(issueView);
    const exclusionFor = (diagnostic: Diagnostic) => {
        const selector = issueExclusionFor(content, diagnostic);
        return selector && mutedIssues.find((entry) => sameIssueExclusion(entry, selector));
    };
    const [severity, setSeverity] = useState("all");
    const [groupBy, setGroupBy] = useState("none");
    const [sort, setSort] = useState("severity");
    const [page, setPage] = useState(0);
    const [active, setActive] = useState<Diagnostic | null>(null);
    const [detail, setDetail] = useState<Diagnostic | null>(null);
    const rows = useRef(new Map<Diagnostic, HTMLTableRowElement>());
    const focusPageStart = useRef(false);
    const lineStarts = useMemo(() => {
        const starts = [0];
        for (let index = 0; index < content.length; index++) {
            if (content[index] === "\n") starts.push(index + 1);
        }
        return starts;
    }, [content]);
    const line = (diagnostic: Diagnostic) => {
        // Binary search avoids rescanning a large specification for every visible issue.
        let low = 0, high = lineStarts.length;
        while (low + 1 < high) {
            const middle = Math.floor((low + high) / 2);
            if (lineStarts[middle] <= diagnostic.from) low = middle;
            else high = middle;
        }
        return low + 1;
    };
    const filtered = useMemo(() => {
        const search = query.trim().toLowerCase();
        return diagnostics.filter((diagnostic) =>
            (severity === "all" || diagnostic.severity === severityToDiagnosticMap[severity]) &&
            (!search || `${diagnostic.source ?? ""} ${diagnostic.message}`.toLowerCase().includes(search)))
            .sort((a, b) => sort === "line" ? a.from - b.from
                : sort === "rule" ? (diagnosticRuleId(a) ?? a.source ?? "").localeCompare(diagnosticRuleId(b) ?? b.source ?? "")
                : (rank[b.severity] ?? 0) - (rank[a.severity] ?? 0) || a.from - b.from);
    }, [diagnostics, query, severity, sort]);
    const maxPage = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
    const currentPage = Math.min(page, maxPage);
    const groupKey = (diagnostic: Diagnostic) =>
        groupBy === "rule" ? diagnosticRuleId(diagnostic) ?? diagnostic.source ?? "Other"
            : groupBy === "line" ? `Line ${line(diagnostic)}` : "";
    const allGroups = new Map<string, Diagnostic[]>();
    for (const diagnostic of filtered) {
        const key = groupKey(diagnostic);
        const entries = allGroups.get(key) ?? [];
        entries.push(diagnostic);
        allGroups.set(key, entries);
    }
    const ordered = [...allGroups.values()].flat();
    const visible = ordered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
    const groups = new Map<string, Diagnostic[]>();
    for (const diagnostic of visible) {
        const key = groupKey(diagnostic);
        const entries = groups.get(key) ?? [];
        entries.push(diagnostic);
        groups.set(key, entries);
    }
    useEffect(() => {
        const previous = previousDiagnostics.current;
        const changed = previousView.current !== issueView || previous.length !== diagnostics.length ||
            previous.some((diagnostic, index) => diagnostic !== diagnostics[index]);
        previousDiagnostics.current = diagnostics;
        previousView.current = issueView;
        if (!changed) return;
        setActive(null);
        setDetail(null);
        setPage(0);
    }, [diagnostics, issueView]);
    const changeFilter = (setValue: (value: string) => void) => (value: string) => {
        setValue(value);
        setPage(0);
    };
    useEffect(() => {
        const row = active ? rows.current.get(active) : undefined;
        if (focusPageStart.current) {
            row?.scrollIntoView?.({ block: "start" });
            row?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
            focusPageStart.current = false;
        } else {
            row?.scrollIntoView?.({ block: "nearest" });
        }
    }, [active, currentPage, groupBy]);
    const changePage = (nextPage: number) => {
        if (nextPage < 0 || nextPage > maxPage || nextPage === currentPage) return;
        focusPageStart.current = true;
        setPage(nextPage);
        setActive(ordered[nextPage * pageSize]);
    };
    useImperativeHandle(ref, () => ({
        reveal(diagnostic) {
            previousDiagnostics.current = unmutedDiagnostics;
            previousView.current = "unmuted";
            setIssueView("unmuted");
            setQuery("");
            setSeverity("all");
            setSort("line");
            setGroupBy("none");
            const ordered = [...unmutedDiagnostics].sort((a, b) => a.from - b.from);
            setPage(Math.max(0, Math.floor(ordered.indexOf(diagnostic) / pageSize)));
            setActive(diagnostic);
        },
    }), [unmutedDiagnostics]);
    const select = (diagnostic: Diagnostic) => {
        setActive(diagnostic);
        onNavigate(diagnostic);
    };
    const activeIndex = active ? ordered.indexOf(active) : -1;
    const move = (offset: number) => {
        const index = activeIndex < 0 ? (offset > 0 ? 0 : ordered.length - 1)
            : (activeIndex + offset + ordered.length) % ordered.length;
        const diagnostic = ordered[index];
        if (!diagnostic) return;
        setPage(Math.floor(index / pageSize));
        select(diagnostic);
    };
    let empty: React.ReactNode;
    if (isLinting) empty = <p role="status">Validating specification...</p>;
    else if (lintError) empty = <p role="alert">{lintError}</p>;
    else if (showingMuted && !diagnostics.length) empty = <><h2>No muted issues.</h2><p>Mute an issue to see it here and add a reason.</p></>;
    else if (!diagnostics.length && !hasDocument) empty = <>
        <h2>Start with a specification</h2><p>Load a YAML file or paste it into the editor.</p>
    </>;
    else if (!diagnostics.length && !rulesSelected) empty = <>
        <h2>Choose rules to validate</h2><p>No automatic checks are selected. This is not a successful validation.</p>
        <scale-button variant="secondary" onClick={onConfigureRules}>Configure rules</scale-button>
    </>;
    else if (!diagnostics.length && mutedCount) empty = <><h2>No unmuted issues.</h2><p>Muted issues are excluded, not passed checks.</p></>;
    else if (!diagnostics.length && (baselineUnavailable || baselineChecking)) empty = <><h2>No issues from the completed checks.</h2>
        <p>Checks requiring a Gitea baseline were skipped.</p></>;
    else if (!diagnostics.length) empty = <><h2>No lint issues.</h2><p>The selected automatic checks found no issues. Manual checks are reviewed separately.</p></>;
    else if (!filtered.length) empty = <><h2>No matching issues</h2><p>Other issues are hidden by the current filters.</p>
        <scale-button variant="secondary" onClick={() => { setQuery(""); setSeverity("all"); }}>Clear filters</scale-button>
    </>;

    return <div className="issuesPanel">
        <div className="panelToolbar">
            <div className="issueViewTabs" role="tablist" aria-label="Issue view">
                {(["unmuted", "muted"] as const).map((view) => <button key={view} type="button" role="tab"
                    id={`${viewId}-${view}`} aria-selected={issueView === view} aria-controls={`${viewId}-results`}
                    tabIndex={issueView === view ? 0 : -1} data-issue-view={view}
                    onClick={() => changeFilter(setIssueView)(view)}
                    onKeyDown={(event) => {
                        const next = event.key === "Home" ? "unmuted" : event.key === "End" ? "muted"
                            : event.key === "ArrowLeft" || event.key === "ArrowRight" ? (view === "muted" ? "unmuted" : "muted") : null;
                        if (!next) return;
                        event.preventDefault();
                        changeFilter(setIssueView)(next);
                        event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-issue-view="${next}"]`)?.focus();
                    }}>
                    {view === "unmuted" ? `Unmuted (${unmutedDiagnostics.length})` : `Muted (${mutedDiagnostics.length})`}
                </button>)}
            </div>
            <div className="filterGrid">
                <ScaleSearch label="Search issues" value={query} onChange={changeFilter(setQuery)} />
                <ScaleSelect label="Severity" value={severity} options={severityOptions} onChange={changeFilter(setSeverity)} />
                <ScaleSelect label="Group by" value={groupBy} onChange={changeFilter(setGroupBy)} options={[
                    { value: "none", label: "No grouping" }, { value: "rule", label: "Rule" }, { value: "line", label: "Line" },
                ]} />
                <ScaleSelect label="Sort by" value={sort} onChange={changeFilter(setSort)} options={[
                    { value: "severity", label: "Severity" }, { value: "line", label: "Line" }, { value: "rule", label: "Rule" },
                ]} />
            </div>
            <div className="panelSummary">
                <span role="status">{isLinting ? "Results pending" : `${filtered.length} of ${diagnostics.length} issues`}</span>
                <div className="inlineActions">
                    {mutedCount > 0 && onManageMuted && <scale-button variant="secondary" size="small"
                        onClick={onManageMuted}>Manage exclusions</scale-button>}
                    <scale-button variant="secondary" size="small" disabled={!filtered.length || isLinting || Boolean(lintError)}
                        onClick={() => move(-1)}>Previous issue</scale-button>
                    <scale-button variant="secondary" size="small" disabled={!filtered.length || isLinting || Boolean(lintError)}
                        onClick={() => move(1)}>Next issue</scale-button>
                </div>
            </div>
            {(baselineUnavailable || baselineChecking) && <div className="panelSummary" role="status">
                <span>{baselineChecking
                    ? <><strong>Checking Gitea connection.</strong> Baseline checks are temporarily skipped (SKIP).
                        Validation will restart automatically if the connection succeeds. Other selected checks continue to run.</>
                    : <><strong>Gitea checks skipped (SKIP).</strong> {baselineUnavailable} Further baseline checks
                        are paused until you retry the connection. Other selected checks continue to run.</>}</span>
                {!baselineChecking && onRetryBaseline && <scale-button variant="secondary" size="small"
                    onClick={onRetryBaseline}>Retry Gitea connection</scale-button>}
            </div>}
        </div>
        <div className="panelScroll" aria-label="Validation results" role="tabpanel"
            id={`${viewId}-results`} aria-labelledby={`${viewId}-${issueView}`} tabIndex={0}>
            {empty ? <div className="emptyState">{empty}</div> : [...groups].map(([key, entries]) =>
                <section key={key} className="issueGroup">
                    {key && <h3 className="issueGroupHeading">{key} <span>({allGroups.get(key)?.length} total · {entries.length} on this page)</span></h3>}
                    <table className={`workspaceTable issuesTable${showingMuted ? " mutedResultsTable" : ""}`}>
                        <caption className="visuallyHidden">{key || "Lint issues"}</caption>
                        <thead><tr><th scope="col">Line</th><th scope="col">Rule</th><th scope="col">Issue</th>
                            <th scope="col">Severity</th>
                            {showingMuted && <th scope="col" className="issueReasonColumn">Reason</th>}
                            <th scope="col" className="issueDetailsColumn"><span className="visuallyHidden">Details</span></th>
                            {(showingMuted ? onUnmute : onMute) && <th scope="col" className="issueMuteColumn">
                                <span className="visuallyHidden">{showingMuted ? "Unmute" : "Mute"}</span></th>}</tr></thead>
                        <tbody>{entries.map((diagnostic) => <tr key={diagnostics.indexOf(diagnostic)}
                            ref={(element) => { if (element) rows.current.set(diagnostic, element); else rows.current.delete(diagnostic); }}
                            data-active={active === diagnostic}
                            aria-selected={active === diagnostic}
                            onClick={(event) => {
                                const selection = event.currentTarget.ownerDocument.getSelection();
                                if (selection && !selection.isCollapsed &&
                                    (event.currentTarget.contains(selection.anchorNode) ||
                                        event.currentTarget.contains(selection.focusNode))) return;
                                select(diagnostic);
                            }}>
                            <td><button className="textAction" onClick={(event) => {
                                event.stopPropagation(); select(diagnostic);
                            }} aria-label={`Go to line ${line(diagnostic)}`}>{line(diagnostic)}</button></td>
                            <td><span className="ruleId" title={diagnostic.source}>{diagnosticRuleId(diagnostic) ?? diagnostic.source ?? "Document"}</span></td>
                            <td><span className="issuePreview" title={diagnostic.message}>{renderMessage(diagnostic.message)}</span></td>
                            <td><span className="severityLabel" data-severity={diagnostic.severity}>
                                <span aria-hidden="true" className="severityDot" />{getSeverityLabel(diagnostic.severity)}</span></td>
                            {showingMuted && <td>
                                <textarea className="exclusionsJson exclusionReason issueReason" rows={2}
                                    aria-label={`Exclusion reason for ${diagnosticRuleId(diagnostic)} on line ${line(diagnostic)}`}
                                    value={exclusionFor(diagnostic)?.reason ?? ""} readOnly={!onIssueReasonChange}
                                    onClick={(event) => event.stopPropagation()}
                                    onChange={(event) => {
                                        const exclusion = exclusionFor(diagnostic);
                                        if (exclusion) onIssueReasonChange?.(exclusion, event.target.value);
                                    }} />
                            </td>}
                            <td><button className="textAction" onClick={(event) => {
                                event.stopPropagation(); setDetail(diagnostic);
                            }} aria-label={`Details for issue on line ${line(diagnostic)}`}>Details</button></td>
                            {showingMuted ? onUnmute && <td>
                                {exclusionFor(diagnostic) && <button className="textAction"
                                    title="Unmute all findings of this rule on this line"
                                    aria-label={`Unmute ${diagnosticRuleId(diagnostic)} on line ${line(diagnostic)}`}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        const exclusion = exclusionFor(diagnostic);
                                        if (exclusion) onUnmute(exclusion);
                                    }}><scale-icon-action-show-password aria-hidden="true" /></button>}
                            </td> : onMute && <td>
                                {issueExclusionFor(content, diagnostic) && <button className="textAction"
                                    title="Mute all findings of this rule on this line until the source changes"
                                    aria-label={`Mute ${diagnosticRuleId(diagnostic)} on line ${line(diagnostic)}`}
                                    onClick={(event) => { event.stopPropagation(); onMute(diagnostic); }}>
                                    <scale-icon-action-hide-password aria-hidden="true" />
                                </button>}
                            </td>}
                        </tr>)}</tbody>
                    </table>
                </section>)}
        </div>
        {!empty && filtered.length > pageSize && <nav className="pagination" aria-label="Issue pages">
            <scale-button variant="secondary" size="small" disabled={currentPage === 0} onClick={() => changePage(currentPage - 1)}>Previous page</scale-button>
            <span>Page {currentPage + 1} of {maxPage + 1} · {pageSize} per page</span>
            <scale-button variant="secondary" size="small" disabled={currentPage === maxPage} onClick={() => changePage(currentPage + 1)}>Next page</scale-button>
        </nav>}
        {detail && <ScaleDialog heading="Issue details" onClose={() => setDetail(null)}>
            <p className="muted">{detail.source} · Line {sourceLineNumber(content, detail.from)} · {getSeverityLabel(detail.severity)}</p>
            <p className="fullMessage">{renderMessage(detail.message)}</p>
            {showingMuted && onUnmute && exclusionFor(detail) ? <scale-button variant="secondary" onClick={() => {
                const exclusion = exclusionFor(detail);
                if (exclusion) onUnmute(exclusion);
                setDetail(null);
            }}><scale-icon-action-show-password aria-hidden="true" />Unmute this rule on this line</scale-button>
                : !showingMuted && onMute && issueExclusionFor(content, detail) && <scale-button variant="secondary" onClick={() => {
                onMute(detail); setDetail(null);
            }}><scale-icon-action-hide-password aria-hidden="true" />Mute this rule on this line</scale-button>}
            <scale-button slot="action" variant="secondary" onClick={() => { select(detail); setDetail(null); }}>Go to source</scale-button>
        </ScaleDialog>}
    </div>;
});

export default IssuesPanel;
