import { describe, it, expect } from "vitest";
import {
  mapFindingsToReplies,
  reviewThreadComments,
  evaluateReplies,
  computeReplyVerdict,
} from "@/lib/review/replies";
import type { Finding, RepoConfig } from "@/lib/db/types";
import type { ReviewComment } from "@/lib/github/replies";
import type { AIProvider } from "@/lib/ai/provider";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    path: "src/a.ts",
    line: 10,
    severity: "major",
    category: "bug",
    comment: "possible null deref",
    blocking: true,
    posted: true,
    ...overrides,
  };
}

function botComment(id: number, path: string, line: number): ReviewComment {
  return {
    id,
    path,
    line,
    body: "bot finding",
    user: { login: "bot" },
    created_at: "2026-01-01T00:00:00Z",
  };
}

function reply(
  id: number,
  inReplyTo: number,
  login: string,
  createdAt: string,
  body = "reply",
): ReviewComment {
  return {
    id,
    in_reply_to_id: inReplyTo,
    path: "src/a.ts",
    line: 10,
    body,
    user: { login },
    created_at: createdAt,
  };
}

const SINCE = new Date("2026-01-01T00:00:00Z");

describe("reviewThreadComments", () => {
  it("keeps the review's top-level comments, with their line, and drops replies and other reviews", () => {
    const own = { ...botComment(100, "AGENTS.md", 323), pull_request_review_id: 7, in_reply_to_id: null };
    const comments: ReviewComment[] = [
      own,
      { ...reply(200, 100, "author", "2026-01-02T00:00:00Z"), pull_request_review_id: 8 },
      { ...botComment(101, "src/a.ts", 10), pull_request_review_id: 6 },
    ];
    expect(reviewThreadComments(comments, 7)).toEqual([own]);
  });
});

describe("mapFindingsToReplies", () => {
  it("maps a finding to author replies via order + path/line", () => {
    const bundles = mapFindingsToReplies({
      findings: [finding()],
      botComments: [botComment(100, "src/a.ts", 10)],
      allComments: [reply(200, 100, "author", "2026-01-02T00:00:00Z")],
      botLogin: "bot",
      since: SINCE,
    });
    expect(bundles).toHaveLength(1);
    expect(bundles[0]?.commentId).toBe(100);
    expect(bundles[0]?.replies).toHaveLength(1);
  });

  it("offers a PR conversation comment posted after the review to every finding thread", () => {
    const bundles = mapFindingsToReplies({
      findings: [finding(), finding({ path: "src/b.ts", line: 4 })],
      botComments: [botComment(100, "src/a.ts", 10), botComment(101, "src/b.ts", 4)],
      allComments: [],
      issueComments: [
        { id: 300, body: "Both lines already have it, see L322", user: { login: "author" }, created_at: "2026-01-02T00:00:00Z" },
      ],
      botLogin: "bot",
      since: SINCE,
    });
    expect(bundles.map((b) => b.commentId)).toEqual([100, 101]);
    expect(bundles[0]?.replies.map((r) => r.body)).toEqual(["Both lines already have it, see L322"]);
  });

  it("ignores conversation comments from the bot, other bots, or before the review", () => {
    const bundles = mapFindingsToReplies({
      findings: [finding()],
      botComments: [botComment(100, "src/a.ts", 10)],
      allComments: [],
      issueComments: [
        { id: 301, body: "Reviewing this pull request.", user: { login: "bot" }, created_at: "2026-01-02T00:00:00Z" },
        { id: 302, body: "Preview deployed", user: { login: "vercel[bot]", type: "Bot" }, created_at: "2026-01-02T00:00:00Z" },
        { id: 303, body: "old", user: { login: "author" }, created_at: "2025-12-31T00:00:00Z" },
      ],
      botLogin: "bot",
      since: SINCE,
    });
    expect(bundles).toHaveLength(0);
  });

  it("ignores replies authored by the bot itself", () => {
    const bundles = mapFindingsToReplies({
      findings: [finding()],
      botComments: [botComment(100, "src/a.ts", 10)],
      allComments: [reply(200, 100, "bot", "2026-01-02T00:00:00Z")],
      botLogin: "bot",
      since: SINCE,
    });
    expect(bundles).toHaveLength(0);
  });

  it("ignores replies created before the since cutoff", () => {
    const bundles = mapFindingsToReplies({
      findings: [finding()],
      botComments: [botComment(100, "src/a.ts", 10)],
      allComments: [reply(200, 100, "author", "2025-12-31T00:00:00Z")],
      botLogin: "bot",
      since: SINCE,
    });
    expect(bundles).toHaveLength(0);
  });

  it("returns no bundle when a finding has no matching comment", () => {
    const bundles = mapFindingsToReplies({
      findings: [finding({ path: "src/z.ts" })],
      botComments: [botComment(100, "src/a.ts", 10)],
      allComments: [reply(200, 100, "author", "2026-01-02T00:00:00Z")],
      botLogin: "bot",
      since: SINCE,
    });
    expect(bundles).toHaveLength(0);
  });
});

const CONFIG: RepoConfig = {
  provider: null,
  model: null,
  reviewProfile: "chill",
  autoVerdict: true,
  customGuidelines: "",
  ignorePatterns: [],
  contextFiles: [],
  maxChunks: 3,
};

describe("computeReplyVerdict", () => {
  it("APPROVES when all blocking findings are resolved", () => {
    const result = computeReplyVerdict({
      findings: [finding({ blocking: true })],
      statuses: [{ index: 0, status: "resolved", note: "" }],
      config: CONFIG,
    });
    expect(result.verdict).toBe("APPROVE");
  });

  it("keeps REQUEST_CHANGES when a blocking finding is unresolved", () => {
    const result = computeReplyVerdict({
      findings: [finding({ blocking: true })],
      statuses: [{ index: 0, status: "unresolved", note: "" }],
      config: CONFIG,
    });
    expect(result.verdict).toBe("REQUEST_CHANGES");
  });

  it("returns COMMENT when a reply needs clarification", () => {
    const result = computeReplyVerdict({
      findings: [finding({ blocking: false })],
      statuses: [{ index: 0, status: "not_determinable", note: "" }],
      config: CONFIG,
    });
    expect(result.verdict).toBe("COMMENT");
  });

  it("respects autoVerdict=false with COMMENT", () => {
    const result = computeReplyVerdict({
      findings: [finding({ blocking: true })],
      statuses: [{ index: 0, status: "resolved", note: "" }],
      config: { ...CONFIG, autoVerdict: false },
    });
    expect(result.verdict).toBe("COMMENT");
    expect(result.forced).toBe("auto_verdict_off");
  });
});

function fakeProvider(
  responseText: string,
  usage = { promptTokens: 0, completionTokens: 0 },
): AIProvider {
  return {
    name: "glm",
    complete: async () => ({ text: responseText, usage }),
  };
}

describe("evaluateReplies", () => {
  const bundles = mapFindingsToReplies({
    findings: [finding()],
    botComments: [botComment(100, "src/a.ts", 10)],
    allComments: [
      reply(200, 100, "author", "2026-01-02T00:00:00Z", "trust me it's fine"),
    ],
    botLogin: "bot",
    since: SINCE,
  });

  it("parses a valid AI JSON verdict", async () => {
    const provider = fakeProvider(
      '{"results":[{"index":0,"status":"unresolved","note":"no evidence"}]}',
    );
    const { statuses } = await evaluateReplies({
      bundles,
      prTitle: "feat",
      prIntentExplanation: "",
      provider,
      model: "glm-4.6",
    });
    expect(statuses[0]?.status).toBe("unresolved");
  });

  it("returns the provider's token usage so the call can be costed", async () => {
    const provider = fakeProvider(
      '{"results":[{"index":0,"status":"resolved","note":"fixed"}]}',
      { promptTokens: 1200, completionTokens: 80 },
    );
    const { usage } = await evaluateReplies({
      bundles,
      prTitle: "feat",
      prIntentExplanation: "",
      provider,
      model: "glm-4.6",
    });
    expect(usage).toEqual({ promptTokens: 1200, completionTokens: 80 });
  });

  it("falls back to not_determinable on unparseable AI output", async () => {
    const provider = fakeProvider("not json at all");
    const { statuses } = await evaluateReplies({
      bundles,
      prTitle: "feat",
      prIntentExplanation: "",
      provider,
      model: "glm-4.6",
    });
    expect(statuses[0]?.status).toBe("not_determinable");
  });

  it("coerces an unknown status to not_determinable", async () => {
    const provider = fakeProvider(
      '{"results":[{"index":0,"status":"totally_fine","note":"x"}]}',
    );
    const { statuses } = await evaluateReplies({
      bundles,
      prTitle: "feat",
      prIntentExplanation: "",
      provider,
      model: "glm-4.6",
    });
    expect(statuses[0]?.status).toBe("not_determinable");
  });
});
