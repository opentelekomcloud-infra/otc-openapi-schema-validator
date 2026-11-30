import fs from "node:fs/promises";
import path from "node:path";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type { NextApiRequest, NextApiResponse } from "next";
import * as yaml from "js-yaml";
import validate, { config as validateConfig } from "@/pages/api/validate";
import convert, { config as convertConfig } from "@/pages/api/convert";
import { requireApiAuth } from "@/lib/apiAuth";
import { functionsMap, runLinter } from "@/lib/linter/runLinter";
import type { NativeExecutionContext } from "@/lib/openapi/executionContext";
import { giteaClient } from "@/clients/gitea";
import { reportPortalClient } from "@/clients/reportportal";
import { fetchRepoMap, fetchSpecFromGitea } from "@/utils/utils";
import { flowExampleContent, readFixtureContent, type Dialect } from "@/tests/fixtures/dual-version/scenarios";

jest.mock("node:fs/promises", () => {
    const actual = jest.requireActual<typeof import("node:fs/promises")>("node:fs/promises");
    return { ...actual, readFile: jest.fn(actual.readFile) };
});
jest.mock("@/lib/apiAuth", () => ({ requireApiAuth: jest.fn(async () => ({ mode: "disabled" })) }));
jest.mock("@/clients/gitea", () => ({ giteaClient: { fetchRawYamlFile: jest.fn(), fetchYamlFile: jest.fn() } }));
jest.mock("@/clients/reportportal", () => ({ reportPortalClient: { importLaunch: jest.fn() } }));
jest.mock("@/utils/utils", () => ({
    fetchRepoMap: jest.fn(), fetchSpecFromGitea: jest.fn(),
    convertMarkdownToPlainText: (value: string) => value,
}));
jest.mock("@/lib/linter/runLinter", () => {
    const actual = jest.requireActual<typeof import("@/lib/linter/runLinter")>("@/lib/linter/runLinter");
    return { ...actual, runLinter: jest.fn(actual.runLinter) };
});
jest.mock("swagger2openapi", () => ({
    convertStr: jest.fn(() => { throw new Error("Native API must not convert"); }),
    convertObj: jest.fn(() => { throw new Error("Native API must not convert"); }),
}), { virtual: true });

type Handler = (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;
type Source = "file_content" | "url" | "disk" | "gitea";
const sources: Source[] = ["file_content", "url", "disk", "gitea"];
const versionId = "BAS-110-01-2507-2507-M";
const structureId = `${versionId}-1`;
const actualFs = jest.requireActual<typeof import("node:fs/promises")>("node:fs/promises");
const originalVersionCheck = functionsMap.checkOASVersion;
const contexts: NativeExecutionContext[] = [];

async function request(handler: Handler, body: unknown, method = "POST") {
    const req = Object.assign(new IncomingMessage(new Socket()), {
        method, headers: {}, query: {}, cookies: {}, env: {}, body,
    }) satisfies NextApiRequest;
    const res = Object.assign(new ServerResponse(req), {
        status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(),
        send: jest.fn().mockReturnThis(), redirect: jest.fn().mockReturnThis(),
        setDraftMode: jest.fn().mockReturnThis(), setPreviewData: jest.fn().mockReturnThis(),
        clearPreviewData: jest.fn().mockReturnThis(), revalidate: jest.fn(async () => undefined),
    }) satisfies NextApiResponse;
    await handler(req, res);
    return res;
}

function sourceBody(source: Source, content: string, dialect: Dialect = "swagger2"): Record<string, unknown> {
    if (source === "file_content") return { file_content: content };
    if (source === "url") {
        jest.mocked(globalThis.fetch).mockResolvedValueOnce(new Response(content));
        return { path: "https://specs.example.invalid/native.yaml" };
    }
    if (source === "gitea") {
        jest.mocked(giteaClient.fetchRawYamlFile).mockResolvedValueOnce(content);
        return { path: "https://gitea.eco.example.invalid/docs/native/src/branch/main/openapi/spec.yaml" };
    }
    const diskPath = path.join(process.cwd(), "src/tests/fixtures/dual-version", `${dialect}.yaml`);
    jest.mocked(fs.readFile).mockImplementation(async (file) =>
        file === diskPath ? content : actualFs.readFile(file, "utf8"));
    return { path: diskPath };
}

beforeEach(() => {
    jest.clearAllMocks();
    contexts.length = 0;
    jest.mocked(fs.readFile).mockImplementation(actualFs.readFile);
    jest.mocked(requireApiAuth).mockResolvedValue({ mode: "disabled" });
    jest.mocked(fetchRepoMap).mockResolvedValue({ reponame: "native", filename: "native" });
    jest.mocked(reportPortalClient.importLaunch).mockResolvedValue(JSON.stringify({ id: "native-launch" }));
    jest.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected native API network access"));
    jest.spyOn(console, "debug").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.spyOn(functionsMap, "checkOASVersion").mockImplementation((document, content, rule, context) => {
        if (context) contexts.push(context);
        return originalVersionCheck(document, content, rule, context);
    });
});
afterEach(() => {
    const converter = jest.requireMock<{ convertStr: jest.Mock; convertObj: jest.Mock }>("swagger2openapi");
    expect(converter.convertStr).not.toHaveBeenCalled();
    expect(converter.convertObj).not.toHaveBeenCalled();
    expect(giteaClient.fetchYamlFile).not.toHaveBeenCalled();
    jest.restoreAllMocks();
});

describe.each<Dialect>(["swagger2", "openapi3"])("%s original API sources", (dialect) => {
    test.each(sources)("%s returns Robot XML as the response body without a ReportPortal import", async (source) => {
        const content = readFixtureContent(dialect);
        const res = await request(validate, {
            ...sourceBody(source, content, dialect), auto_rules: [versionId], export: "robot",
        });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.getHeader("Content-Type")).toBe("application/xml; charset=utf-8");
        expect(res.getHeader("Content-Disposition")).toBe('attachment; filename="robot-report.xml"');
        expect(res.send).toHaveBeenCalledWith(expect.stringContaining('<robot generator="api-validator"'));
        const xml = jest.mocked(res.send).mock.calls[0][0];
        expect(xml).toContain(`Rule ${versionId}`);
        expect(xml).toContain('schemaversion="4"');
        expect(xml).toContain('status="SKIP"');
        expect(res.json).not.toHaveBeenCalled();
        expect(reportPortalClient.importLaunch).not.toHaveBeenCalled();
    });

    test.each(sources)("%s CCE-shaped flow examples return rule findings rather than a global parser failure", async (source) => {
        const content = flowExampleContent(dialect);
        const successId = "STC-010-01-2507-2507-M-2";
        const res = await request(validate, {
            ...sourceBody(source, content, dialect), auto_rules: [versionId, structureId, successId],
        });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(jest.mocked(runLinter).mock.calls[0][0]).toBe(content);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            conversion: { converted: false },
            diagnostics: [expect.objectContaining({
                source: expect.stringContaining(successId), from: content.indexOf("get:"), lineNumber: 6,
                message: expect.stringContaining("Missing: 200"),
            })],
        }));
    });

    test.each(sources)("%s executes all 67 native bindings with the untouched source and context", async (source) => {
        const content = `# original source\r\n${readFixtureContent(dialect).replace(/\r?\n/g, "\r\n")}`;
        jest.mocked(fetchSpecFromGitea).mockResolvedValue(yaml.load(content, { json: true }));
        const res = await request(validate, sourceBody(source, content, dialect));
        expect(res.status).toHaveBeenCalledWith(200);
        expect(runLinter).toHaveBeenCalledTimes(1);
        expect(jest.mocked(runLinter).mock.calls[0][0]).toBe(content);
        expect(jest.mocked(runLinter).mock.calls[0][1]).toHaveLength(67);
        expect(contexts).toHaveLength(1);
        expect(contexts[0].originalContent).toBe(content);
        expect(contexts[0].classification).toMatchObject({ ok: true, value: { dialect } });
        expect(contexts[0].document).toHaveProperty(dialect === "swagger2" ? "definitions" : "components");
        if (dialect === "swagger2") expect(contexts[0].document).not.toHaveProperty("openapi");
        expect(fetchSpecFromGitea).toHaveBeenCalledTimes(1);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            conversion: { converted: false },
            diagnostics: expect.not.arrayContaining([expect.objectContaining({ message: expect.stringContaining("execution failed") })]),
            rules: expect.objectContaining({ auto_total: 67, auto_selected: 67, manual_total: 28, manual_selected: 28 }),
        }));
    });

    test.each(sources)("%s keeps duplicate declarations and exact original diagnostic offsets", async (source) => {
        const marker = dialect === "swagger2" ? "swagger: '2.0'" : "openapi: 3.0.3";
        const content = `# source comment\r\n${marker}\r\ninfo: {}\r\npaths:\r\n  /v1/resources:\r\n    get: {}\r\n    get: {}\r\n`;
        const res = await request(validate, { ...sourceBody(source, content, dialect), auto_rules: [versionId, structureId] });
        const from = content.indexOf("/v1/resources");
        expect(res.status).toHaveBeenCalledWith(200);
        expect(jest.mocked(runLinter).mock.calls[0][0]).toBe(content);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            conversion: { converted: false },
            diagnostics: [expect.objectContaining({
                from, to: from + "/v1/resources".length, lineNumber: 5,
                message: expect.stringContaining("GET (2 declarations; lines 6, 7)"),
            })],
        }));
    });
});

test.each(sources)("%s parser failures return 400 with diagnostics and cannot create ReportPortal launches", async (source) => {
    const content = "# source\r\nswagger: [\r\n";
    const res = await request(validate, { ...sourceBody(source, content), auto_rules: [versionId], export: "xml" });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        error: expect.stringContaining("Specification parsing error"),
        conversion: { converted: false },
        diagnostics: [expect.objectContaining({ source: "parser", lineNumber: expect.any(Number) })],
        rules: expect.objectContaining({ auto_total: 67, auto_selected: 1 }),
    }));
    expect(reportPortalClient.importLaunch).not.toHaveBeenCalled();
});

test.each([
    'swagger: 2.0\ninfo: {}\npaths: {}\n',
    '{"swagger":"2.0","info":{},"paths":{},}',
    'swagger: "2.0"\ninfo: {}\npaths: {}\npaths: {}\n',
])("retains runtime numeric/flow/duplicate-key acceptance without converter repair: %s", async (content) => {
    const res = await request(validate, { file_content: content, auto_rules: [versionId] });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ conversion: { converted: false }, diagnostics: [] }));
    expect(jest.mocked(runLinter).mock.calls[0][0]).toBe(content);
});

test.each(["openapi: 3.1.0", "openapi: 3.0.3\nswagger: '2.0'", "info: {}"])(
    "format errors stay selected-rule diagnostics, not a global HTTP version gate: %s", async (marker) => {
        const res = await request(validate, { file_content: `${marker}\npaths: {}\n`, auto_rules: [versionId] });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            diagnostics: [expect.objectContaining({ source: expect.stringContaining(versionId) })],
            conversion: { converted: false },
        }));
    },
);

test("native XML export preserves original lines, selected-rule failures, title and compatibility metadata", async () => {
    const content = "# original\r\nswagger: '2.0'\r\ninfo: {title: Native API, version: v1}\r\npaths:\r\n  /v1/resources:\r\n    get: {}\r\n    get: {}\r\n";
    const res = await request(validate, {
        file_content: content, auto_rules: [versionId, structureId], manual_rules: ["not-selected"], export: "xml",
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(reportPortalClient.importLaunch).toHaveBeenCalledWith(expect.objectContaining({
        launch: "Service: Native API",
        xml: expect.stringContaining("Line 5:"),
    }));
    expect(jest.mocked(reportPortalClient.importLaunch).mock.calls[0][0].xml).toContain('status="FAIL"');
    expect(res.json).toHaveBeenCalledWith({
        success: true, launch: { id: "native-launch" }, conversion: { converted: false },
        statistics: {
            status: "FAILED", total_rules: 2, passed_rules: 1, failed_rules: 1, skipped_rules: 0, total_issues: 1,
        },
    });
});

describe("validation response statistics", () => {
    const skipId = "BAS-080-01-2507-2507-M";
    const successId = "STC-010-01-2507-2507-M-2";
    const content = "swagger: '2.0'\ninfo: {title: Statistics, version: v1}\npaths:\n  /one:\n    get:\n      responses: {'400': {description: Bad request}}\n  /two:\n    get:\n      responses: {'400': {description: Bad request}}\n";
    test.each([undefined, "xml"] as const)("mode %s counts unique failed rules, every issue and manual/baseline skips", async (exportMode) => {
        jest.mocked(fetchRepoMap).mockResolvedValue(null);
        const res = await request(validate, {
            file_content: content, auto_rules: [versionId, successId, skipId], export: exportMode,
        });
        const response = res.json.mock.calls[0][0];
        expect(res.status).toHaveBeenCalledWith(200);
        expect(response.statistics).toEqual({
            status: "FAILED", total_rules: 31, passed_rules: 1, failed_rules: 1, skipped_rules: 29, total_issues: 2,
        });
        expect(Object.keys(response).at(-1)).toBe("statistics");
        if (exportMode === "xml") {
            const xml = jest.mocked(reportPortalClient.importLaunch).mock.calls[0][0].xml;
            expect((xml.match(/<test /g) ?? []).length).toBe(response.statistics.total_rules);
            for (const [status, count] of [["PASS", 1], ["FAIL", 1], ["SKIP", 29]] as const) {
                expect((xml.match(new RegExp(`<status status="${status}"`, "g")) ?? []).length -
                    (xml.match(new RegExp(`<suite[^>]*>\\s*<status status="${status}"`, "g")) ?? []).length).toBe(count);
            }
        }
    });
    test.each([undefined, "xml"] as const)("mode %s statistics omit excluded rules and findings without calling them passed", async (exportMode) => {
        const baseline = await request(validate, { file_content: content, auto_rules: [versionId] });
        const manualId: string = baseline.json.mock.calls[0][0].rules.manual[0].id;
        const res = await request(validate, {
            file_content: content, auto_rules: [versionId, successId], exclude_auto_rules: [versionId],
            manual_rules: [manualId], exclude_manual_rules: [manualId],
            exclude_issues: [{ rule_id: successId, line_number: 5 }, { rule_id: successId, line_number: 8 }],
            export: exportMode,
        });
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            statistics: { status: "SKIPPED", total_rules: 0, passed_rules: 0, failed_rules: 0, skipped_rules: 0, total_issues: 0 },
        }));
    });
    test("partially excluded findings leave their failed rule and only retained issues counted", async () => {
        const res = await request(validate, {
            file_content: content, auto_rules: [versionId, successId], manual_rules: ["not-selected"],
            exclude_issues: [{ rule_id: successId, line_number: 5 }],
        });
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            statistics: { status: "FAILED", total_rules: 2, passed_rules: 1, failed_rules: 1, skipped_rules: 0, total_issues: 1 },
        }));
    });
    test.each([
        { auto_rules: [versionId], manual_rules: ["not-selected"], expected: { status: "PASSED", total_rules: 1, passed_rules: 1, skipped_rules: 0 } },
        { auto_rules: [skipId], manual_rules: ["not-selected"], expected: { status: "SKIPPED", total_rules: 1, passed_rules: 0, skipped_rules: 1 } },
    ])("clean validation reports $expected.status without counting skips as issues", async ({ expected, ...selection }) => {
        jest.mocked(fetchRepoMap).mockResolvedValue(null);
        const res = await request(validate, { file_content: content, ...selection });
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            statistics: { ...expected, failed_rules: 0, total_issues: 0 },
        }));
    });
    test("a parser failure cannot mark unexecuted rules passed", async () => {
        const res = await request(validate, {
            file_content: "swagger: [", auto_rules: [versionId, structureId], manual_rules: ["not-selected"],
        });
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            statistics: { status: "FAILED", total_rules: 2, passed_rules: 0, failed_rules: 0, skipped_rules: 2, total_issues: 1 },
        }));
    });
});

test("selection, exclusions and counts are unchanged for a native Swagger input", async () => {
    const res = await request(validate, {
        file_content: "swagger: '2.0'\ninfo: {}\npaths: {}\n",
        auto_rules: [versionId, structureId], exclude_auto_rules: [structureId],
        manual_rules: ["not-selected"],
    });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(jest.mocked(runLinter).mock.calls[0][1]).toEqual([expect.objectContaining({ id: versionId })]);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        rules: expect.objectContaining({ auto_total: 67, auto_selected: 1, manual_total: 28, manual_selected: 0 }),
    }));
});

test("automatic and manual rule exclusions accept reasons without changing selection semantics", async () => {
    const file_content = readFixtureContent("swagger2");
    const baseline = await request(validate, { file_content, auto_rules: [versionId] });
    const manualId: string = baseline.json.mock.calls[0][0].rules.manual[0].id;
    const res = await request(validate, {
        file_content, auto_rules: [versionId], manual_rules: [manualId],
        exclude_auto_rules: [{ rule_id: versionId, reason: "Covered separately" }],
        exclude_manual_rules: [{ rule_id: manualId, reason: "Not applicable" }],
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        rules: expect.objectContaining({ auto_selected: 0, manual_selected: 0 }),
        exclusions: {
            exclude_auto_rules: [{ rule_id: versionId, reason: "Covered separately" }],
            exclude_manual_rules: [{ rule_id: manualId, reason: "Not applicable" }],
            exclude_issues: [],
        },
    }));
});

test.each(["exclude_auto_rules", "exclude_manual_rules", "exclude_issues"])("invalid %s reason returns 400 before source I/O", async (field) => {
    const entry = { rule_id: versionId, ...(field === "exclude_issues" ? { line_number: 1 } : {}), reason: 42 };
    const res = await request(validate, { path: "https://specs.example.invalid/unused.yaml", [field]: [entry] });
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({ error: expect.stringContaining("reason") });
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(runLinter).not.toHaveBeenCalled();
});

test("file_content retains precedence over a URL without any source fetch", async () => {
    const res = await request(validate, {
        file_content: "swagger: '2.0'\ninfo: {}\npaths: {}\n",
        path: "https://specs.example.invalid/ignored.yaml", auto_rules: [versionId],
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(globalThis.fetch).not.toHaveBeenCalled();
});

test("missing baseline returns an explicit selected-rule skip, not a parser failure", async () => {
    jest.mocked(fetchRepoMap).mockResolvedValue(null);
    const res = await request(validate, {
        file_content: "swagger: '2.0'\ninfo: {}\npaths: {}\n",
        auto_rules: ["BAS-080-01-2507-2507-M"],
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        diagnostics: [expect.objectContaining({
            from: 0, to: 0, lineNumber: 1, source: expect.stringContaining("BAS-080-"),
            ruleOutcome: "skip", severity: "Medium", message: expect.stringContaining("Rule skipped:"),
        })],
    }));
});

describe("rule and source-line issue exclusions", () => {
    const successId = "STC-010-01-2507-2507-M-2";
    const content = "swagger: '2.0'\r\ninfo: {title: Exclusions, version: v1}\r\npaths:\r\n  /one:\r\n    get:\r\n      responses: {'400': {description: Bad request}}\r\n  /two:\r\n    get:\r\n      responses: {'400': {description: Bad request}}\r\n";
    const body = { file_content: content, auto_rules: [versionId, successId], manual_rules: ["not-selected"] };
    test("issue reasons remain auditable while exclusions still match only rule and line", async () => {
        const exclusion = { rule_id: successId, line_number: 5, reason: "Intentional response" };
        const res = await request(validate, { ...body, exclude_issues: [exclusion] });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            diagnostics: [expect.objectContaining({ lineNumber: 8 })],
            excluded_issues: [expect.objectContaining({ lineNumber: 5 })],
            exclusions: { exclude_auto_rules: [], exclude_manual_rules: [], exclude_issues: [exclusion] },
        }));
    });
    test("ReportPortal returns exclusion reasons without exporting excluded findings", async () => {
        const exclusion = { rule_id: successId, line_number: 5, reason: "Intentional response" };
        const res = await request(validate, { ...body, export: "xml", exclude_issues: [exclusion] });
        expect(res.status).toHaveBeenCalledWith(200);
        const xml = jest.mocked(reportPortalClient.importLaunch).mock.calls[0][0].xml;
        expect(xml).toContain("Line 8:");
        expect(xml).not.toContain("Line 5:");
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            exclusions: { exclude_auto_rules: [], exclude_manual_rules: [], exclude_issues: [exclusion] },
        }));
    });
    test.each(["swagger2", "openapi3"] as const)("%s excludes only the matching rule/line and keeps other breaches", async (dialect) => {
        const source = dialect === "swagger2" ? content : content.replace("swagger: '2.0'", "openapi: 3.0.3");
        const exclusion = { rule_id: successId, line_number: 5 };
        const res = await request(validate, { ...body, file_content: source, exclude_issues: [exclusion, exclusion] });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            diagnostics: [expect.objectContaining({ lineNumber: 8, source: expect.stringContaining(successId) })],
            excluded_issues: [expect.objectContaining({ lineNumber: 5, source: expect.stringContaining(successId) })],
            rules: expect.objectContaining({ auto_selected: 2 }),
        }));
    });
    test("unmatched rule/line pairs have no effect and an empty audit list", async () => {
        const res = await request(validate, { ...body,
            exclude_issues: [{ rule_id: versionId, line_number: 5 }, { rule_id: successId, line_number: 6 }],
        });
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            diagnostics: expect.arrayContaining([
                expect.objectContaining({ lineNumber: 5 }), expect.objectContaining({ lineNumber: 8 }),
            ]), excluded_issues: [],
        }));
    });
    test("excluding one rule does not suppress another rule on the same JSON source line", async () => {
        const source = JSON.stringify({ openapi: "3.1.0", info: {}, paths: { "/one": { get: { responses: {} } } } });
        const res = await request(validate, { ...body, file_content: source,
            exclude_issues: [{ rule_id: successId, line_number: 1 }],
        });
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            diagnostics: [expect.objectContaining({ lineNumber: 1, source: expect.stringContaining(versionId) })],
            excluded_issues: [expect.objectContaining({ lineNumber: 1, source: expect.stringContaining(successId) })],
        }));
    });
    test.each([
        null, {}, "5", [null], [{ rule_id: "", line_number: 5 }],
        [{ rule_id: successId, line_number: "5" }], [{ rule_id: successId, line_number: 0 }],
        [{ rule_id: successId, line_number: -1 }], [{ rule_id: successId, line_number: 1.5 }],
    ])("invalid selector %j returns 400 before source I/O or validation", async (exclude_issues) => {
        const res = await request(validate, { path: "https://specs.example.invalid/unused.yaml", exclude_issues });
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({ error: expect.stringContaining('exclude_issues') });
        expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(fs.readFile).not.toHaveBeenCalled();
        expect(runLinter).not.toHaveBeenCalled();
    });
    test("parser errors cannot be excluded or exported", async () => {
        const res = await request(validate, { file_content: "swagger: [", export: "robot",
            exclude_issues: [{ rule_id: "parser", line_number: 1 }],
        });
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            diagnostics: [expect.objectContaining({ source: "parser" })],
        }));
        expect(res.send).not.toHaveBeenCalled();
        expect(reportPortalClient.importLaunch).not.toHaveBeenCalled();
    });
});

test.each([validate, convert])("authentication and method checks precede source I/O for %p", async (handler) => {
    jest.mocked(requireApiAuth).mockResolvedValueOnce(null);
    expect((await request(handler, {})).status).toHaveBeenCalledWith(401);
    expect((await request(handler, {}, "GET")).status).toHaveBeenCalledWith(405);
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(runLinter).not.toHaveBeenCalled();
    expect(giteaClient.fetchRawYamlFile).not.toHaveBeenCalled();
});

test.each([{}, { file_content: "" }, { file_content: "swagger: [" }])("deprecated conversion POST returns 410 without inspecting or converting %j", async (body) => {
    const res = await request(convert, body);
    expect(res.status).toHaveBeenCalledWith(410);
    expect(res.json).toHaveBeenCalledWith({ error: expect.stringContaining("/api/validate") });
    expect(runLinter).not.toHaveBeenCalled();
});

test("both endpoints retain the 10 MB body limit and native PDF export retains its existing statuses", async () => {
    expect(validateConfig.api.bodyParser.sizeLimit).toBe("10mb");
    expect(convertConfig.api.bodyParser.sizeLimit).toBe("10mb");
    const body = { file_content: "swagger: '2.0'\ninfo: {}\npaths: {}\n", auto_rules: [versionId], export: "pdf" };
    expect((await request(validate, body)).status).toHaveBeenCalledWith(400);
    expect((await request(validate, { ...body, out: "report.pdf" })).status).toHaveBeenCalledWith(501);
    expect(reportPortalClient.importLaunch).not.toHaveBeenCalled();
});
